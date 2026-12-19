const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const archiver = require('archiver');
const { pipeline } = require('node:stream/promises');
const { Readable } = require('node:stream');
const securityConfig = require('../../../config/security.config');
const databaseConfig = require('../../../config/database.config');
const { ForbiddenError, ServiceUnavailableError } = require('../../../shared/errors/AppError');

const exec = promisify(execFile);
const helper = fs.readFileSync(path.join(__dirname, 'account-files.py'), 'utf8');
const backend = path.resolve(__dirname, '../../..');

async function command(username, request) {
  if (process.platform !== 'linux' || !/^[a-zA-Z_][a-zA-Z0-9_.-]*\$?$/.test(username || '')) {
    throw new ForbiddenError('A verified Linux account is required');
  }
  let entry;
  try {
    ({ stdout: entry } = await exec('/usr/bin/getent', ['passwd', username]));
  } catch {
    throw new ForbiddenError('The Linux account could not be resolved');
  }
  const [name, , uid, gid] = entry.trim().split(':');
  if (name !== username || !/^\d+$/.test(uid) || !/^\d+$/.test(gid) || Number(uid) === 0) {
    throw new ForbiddenError('The Linux account is unavailable for file operations');
  }
  return ['--reuid', uid, '--regid', gid, '--init-groups', '--inh-caps=-all',
    '--ambient-caps=-all', '--no-new-privs', '/usr/bin/python3', '-I', '-c', helper,
    JSON.stringify({
      shares: securityConfig.sharedStorageDirs,
      protected: [backend, path.dirname(databaseConfig.dbPath), '/bin', '/boot', '/dev', '/etc',
        '/lib', '/lib32', '/lib64', '/libx32', '/lost+found', '/opt', '/proc', '/root', '/run',
        '/sbin', '/srv', '/sys', '/usr', '/var'],
      ...request,
    })];
}

function parse(stdout) {
  const result = JSON.parse(stdout);
  if (result.error) throw new ForbiddenError(result.error);
  return result.data;
}

async function access(user, operation, targetPath, option) {
  const args = await command(user?.username, { operation, path: targetPath, option });
  let stdout;
  try {
    ({ stdout } = await exec('/usr/bin/setpriv', args, { cwd: '/', timeout: 15000 }));
  } catch {
    throw new ServiceUnavailableError('Linux file helper could not complete the request');
  }
  return parse(stdout);
}

async function download(user, targetPath) {
  const args = await command(user?.username, { operation: 'download', path: targetPath });
  const child = spawn('/usr/bin/setpriv', args, { cwd: '/', stdio: ['ignore', 'pipe', 'ignore'] });
  child.on('error', (error) => child.stdout.destroy(error));
  let header = Buffer.alloc(0);
  const chunks = child.stdout[Symbol.asyncIterator]();
  try {
    for (let next = await chunks.next(); !next.done; next = await chunks.next()) {
      header = Buffer.concat([header, next.value]);
      const end = header.indexOf(10);
      if (end < 0) continue;
      const info = parse(header.subarray(0, end).toString());
      const stream = Readable.from((async function* () {
        yield header.subarray(end + 1);
        for await (const chunk of chunks) yield chunk;
      })());
      stream.on('close', () => child.kill());
      return { ...info, stream };
    }
    throw new ServiceUnavailableError('Linux file helper could not open the file');
  } catch (error) {
    child.kill();
    throw error;
  }
}

async function withSnapshot(user, targetPath, use) {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'taskmgr-artifact-'));
  try {
    const file = await download(user, targetPath);
    const snapshot = path.join(directory, file.name);
    await pipeline(file.stream, fs.createWriteStream(snapshot, { flags: 'wx', mode: 0o600 }));
    if ((await fs.promises.stat(snapshot)).size !== file.size) {
      throw new Error('The file changed while it was being prepared for transfer');
    }
    return await use(snapshot);
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

function resultFolderName(run) {
  const label = run.sourceFilename.normalize('NFC')
    .replace(/[^\p{L}\p{N} _-]/gu, ' ').replace(/ +/g, ' ').trim();
  const shortLabel = Array.from(label).slice(0, 48).join('').trim() || 'Run';
  const time = new Date(run.createdAt).toISOString().slice(0, 19).replace('T', ' ').replace(/:/g, '-');
  return `${shortLabel} ? ${time} UTC ? ${run.id.slice(4)}`;
}

function capturePath(outputDir, stream) {
  return [path.join(outputDir, '..', `supervisor-${stream}.log`),
    path.join(outputDir, `.taskmgr-${stream}.log`)].find(candidate =>
    fs.lstatSync(candidate, { throwIfNoEntry: false })?.isFile());
}

function isLegacyEmptyCapture(run, artifact, workspace) {
  if (artifact.sizeBytes !== 0 || path.basename(run.outputDir) !== run.id) return false;
  const match = /^(_*)task-manager-(stdout|stderr)\.log$/.exec(artifact.filename);
  if (!match) return false;
  try {
    const source = capturePath(workspace, match[2]);
    if (!source || fs.lstatSync(source).size !== 0) return false;
    let generated = `task-manager-${match[2]}.log`;
    while (fs.lstatSync(path.join(workspace, generated), { throwIfNoEntry: false })?.isFile()) {
      generated = `_${generated}`;
    }
    return artifact.filename === generated;
  } catch {
    return false;
  }
}

async function publish(run) {
  if (!/^run_[a-f0-9]+$/.test(run.id)) throw new Error('Invalid result ID');
  if (await fs.promises.realpath(run.outputDir) !== path.resolve(run.outputDir)) {
    throw new Error('Run output directory must not be a symbolic link');
  }
  const files = new Map();
  for (const entry of await fs.promises.readdir(run.outputDir, { withFileTypes: true })) {
    if (entry.isFile() && !entry.name.startsWith('.taskmgr-')) {
      files.set(entry.name, path.join(run.outputDir, entry.name));
    }
  }
  const names = new Set([...files.keys()].map(name => name.toLowerCase()));
  const captures = new Set();
  for (const [stream, label] of [['stdout', 'Standard output'], ['stderr', 'Standard error']]) {
    const source = capturePath(run.outputDir, stream);
    if (!source || fs.lstatSync(source).size === 0) continue;
    let name = `${label}.log`;
    for (let suffix = 2; names.has(name.toLowerCase()); suffix++) {
      name = `${label} (${suffix}).log`;
    }
    names.add(name.toLowerCase());
    files.set(name, source);
    captures.add(name);
  }
  const args = await command(run.ownerUsername, { operation: 'publish', runId: run.id, folderName: resultFolderName(run) });
  const child = spawn('/usr/bin/setpriv', args, { cwd: '/', stdio: ['pipe', 'pipe', 'ignore'] });
  const result = new Promise((resolve, reject) => {
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (data) => { stdout += data; });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) return reject(new Error('Could not publish run results'));
      try { resolve(parse(stdout)); } catch (error) { reject(error); }
    });
  });
  const archive = archiver('zip');
  const writing = pipeline(archive, child.stdin);
  try {
    for (const [name, source] of files) {
      const handle = await fs.promises.open(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const stat = await handle.stat();
      if (!stat.isFile() || (captures.has(name) && stat.size === 0)) {
        await handle.close();
        continue;
      }
      archive.append(handle.createReadStream(), { name });
    }
    await Promise.all([archive.finalize(), writing, result]);
    return await result;
  } catch (error) {
    archive.destroy();
    child.kill();
    await Promise.allSettled([writing, result]);
    throw error;
  }
}

module.exports = { access, download, publish, withSnapshot, resultFolderName, isLegacyEmptyCapture };
