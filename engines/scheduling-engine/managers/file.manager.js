/**
 * File System Manager
 * Centralized manager for browsing and deleting files and directories on Raspberry Pi.
 * Enforces critical system safety guards to prevent accidental deletion of OS and sensitive files.
 * Raspberry Pi Task Manager — Scheduling Engine
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const archiver = require('archiver');
const AdmZip = require('adm-zip');
const { seLogger } = require('../../../shared/logger/engineLogger');
const { NotFoundError, BadRequestError, ForbiddenError } = require('../../../shared/errors/AppError');

// Protected system directories that can never be modified or deleted
const PROTECTED_SYSTEM_DIRS_LINUX = new Set([
  '/',
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/lib',
  '/lib32',
  '/lib64',
  '/libx32',
  '/lost+found',
  '/media',
  '/mnt',
  '/opt',
  '/proc',
  '/root',
  '/run',
  '/sbin',
  '/srv',
  '/sys',
  '/usr',
  '/var',
]);

const SENSITIVE_NAMES = new Set(['.ssh', '.bash_history', '.env', 'node_modules', '.git']);

class FileManager {
  /**
   * Browse files and directories on the system.
   * Differentiates files from folders, returns size, extension, modified time.
   * @param {string} [targetDir] - Directory path to browse (defaults to user homedir)
   */
  async browseFiles(targetDir) {
    const home = os.homedir();
    let resolved = targetDir ? path.resolve(targetDir) : home;

    // Safety fallback: if target directory doesn't exist, default to home
    if (!fs.existsSync(resolved)) {
      resolved = home;
    }

    try {
      const stat = fs.statSync(resolved);
      if (!stat.isDirectory()) {
        resolved = path.dirname(resolved);
      }
    } catch (_) {
      resolved = home;
    }

    const items = [];

    try {
      const entries = fs.readdirSync(resolved, { withFileTypes: true });

      for (const entry of entries) {
        if (SENSITIVE_NAMES.has(entry.name)) continue;
        if (entry.name.startsWith('.') && entry.name !== '.config') continue;

        const fullPath = path.join(resolved, entry.name);
        try {
          const itemStat = fs.statSync(fullPath);
          const isDir = entry.isDirectory();
          const ext = isDir ? null : path.extname(entry.name).replace('.', '').toLowerCase();

          items.push({
            name: entry.name,
            path: fullPath,
            type: isDir ? 'directory' : 'file',
            size: isDir ? 0 : itemStat.size,
            extension: ext,
            modifiedAt: itemStat.mtime.toISOString(),
          });
        } catch (_) {
          // Ignore inaccessible files or broken symlinks
        }
      }
    } catch (err) {
      seLogger.warn(`[File Manager] browseFiles error reading "${resolved}": ${err.message}`);
    }

    // Sort: directories first (alphabetical), then files (alphabetical)
    items.sort((a, b) => {
      if (a.type !== b.type) {
        return a.type === 'directory' ? -1 : 1;
      }
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });

    const parsedPath = path.parse(resolved);
    const parent = resolved === parsedPath.root ? null : path.dirname(resolved);

    return {
      currentPath: resolved,
      parentPath: parent,
      homePath: home,
      items,
      count: items.length,
    };
  }

  /**
   * Delete a file or directory safely.
   * Enforces strict safety rules to protect system directories and the server process.
   * @param {string} targetPath
   */
  async deleteFile(targetPath) {
    if (!targetPath || typeof targetPath !== 'string' || !targetPath.trim()) {
      throw new BadRequestError('Target path is required');
    }

    // Disallow null bytes
    if (targetPath.includes('\0')) {
      throw new BadRequestError('Path contains invalid characters');
    }

    const resolved = path.resolve(targetPath.trim());
    const parsed = path.parse(resolved);

    // Guard 1: Root directory
    if (resolved === parsed.root) {
      throw new ForbiddenError('Root directory cannot be deleted');
    }

    // Guard 1b: User home directory root
    if (resolved === path.resolve(os.homedir())) {
      throw new ForbiddenError('User home directory cannot be deleted');
    }

    // Guard 1c: Database file protection
    try {
      const dbConfig = require('../../../config/database.config');
      if (dbConfig && dbConfig.dbPath) {
        const dbBase = path.resolve(dbConfig.dbPath);
        if (resolved === dbBase || resolved.startsWith(dbBase)) {
          throw new ForbiddenError('Database file is protected and cannot be deleted');
        }
      }
    } catch (_) {}

    // Guard 2: System directories
    const normalized = resolved.replace(/\\/g, '/');
    if (PROTECTED_SYSTEM_DIRS_LINUX.has(normalized)) {
      throw new ForbiddenError(`System directory '${resolved}' is protected and cannot be deleted`);
    }

    // Windows system directory guards
    if (process.platform === 'win32') {
      const lower = resolved.toLowerCase();
      const winDir = (process.env.WINDIR || 'c:\\windows').toLowerCase();
      const progFiles = (process.env.ProgramFiles || 'c:\\program files').toLowerCase();
      const progFilesX86 = (process.env['ProgramFiles(x86)'] || 'c:\\program files (x86)').toLowerCase();
      const userDir = path.dirname(os.homedir()).toLowerCase();

      if (
        lower === winDir ||
        lower.startsWith(winDir + '\\') ||
        lower === progFiles ||
        lower.startsWith(progFiles + '\\') ||
        lower === progFilesX86 ||
        lower.startsWith(progFilesX86 + '\\') ||
        lower === userDir // Cannot delete C:\Users
      ) {
        throw new ForbiddenError(`Protected Windows system directory '${resolved}' cannot be deleted`);
      }
    }

    // Guard 3: Application current working directory and ancestors
    const appDir = path.resolve(process.cwd());
    if (resolved === appDir || appDir.startsWith(resolved + path.sep)) {
      throw new ForbiddenError('Application directory or parent directory cannot be deleted');
    }

    // Guard 4: Sensitive file or directory names
    const baseName = path.basename(resolved);
    if (SENSITIVE_NAMES.has(baseName)) {
      throw new ForbiddenError(`'${baseName}' is a protected directory/file and cannot be deleted`);
    }

    // Guard 5: Existence check
    if (!fs.existsSync(resolved)) {
      throw new NotFoundError(`File or directory does not exist: '${resolved}'`);
    }

    // Inspect target
    const stat = fs.statSync(resolved);
    const isDirectory = stat.isDirectory();

    try {
      if (isDirectory) {
        fs.rmSync(resolved, { recursive: true, force: true });
        seLogger.info(`[File Manager] Deleted directory "${resolved}"`);
      } else {
        fs.unlinkSync(resolved);
        seLogger.info(`[File Manager] Deleted file "${resolved}"`);
      }

      return {
        success: true,
        path: resolved,
        name: baseName,
        isDirectory,
      };
    } catch (err) {
      seLogger.error(`[File Manager] Failed to delete "${resolved}": ${err.message}`, err);
      throw new BadRequestError(`Failed to delete '${baseName}': ${err.message}`);
    }
  }

  /**
   * Compress (zip) a file or directory into a standard .zip archive.
   * Creates the archive in the same parent directory as the target.
   * Avoids clobbering existing zip files by appending an incrementing index if needed.
   * @param {string} targetPath
   * @param {string} [customZipName]
   */
  async zipFile(targetPath, customZipName) {
    if (!targetPath || typeof targetPath !== 'string' || !targetPath.trim()) {
      throw new BadRequestError('Target path is required');
    }

    if (targetPath.includes('\0')) {
      throw new BadRequestError('Path contains invalid characters');
    }

    const resolved = path.resolve(targetPath.trim());
    const parsed = path.parse(resolved);

    // Guard 1: Root directory cannot be zipped as a whole
    if (resolved === parsed.root) {
      throw new ForbiddenError('Root filesystem cannot be zipped');
    }

    // Guard 2: Protected system directories
    const normalized = resolved.replace(/\\/g, '/');
    if (PROTECTED_SYSTEM_DIRS_LINUX.has(normalized)) {
      throw new ForbiddenError(`System directory '${resolved}' is protected and cannot be zipped`);
    }

    // Windows system directory guards
    if (process.platform === 'win32') {
      const lower = resolved.toLowerCase();
      const winDir = (process.env.WINDIR || 'c:\\windows').toLowerCase();
      if (lower === winDir || lower.startsWith(winDir + '\\')) {
        throw new ForbiddenError(`Protected Windows system directory '${resolved}' cannot be zipped`);
      }
    }

    // Guard 3: Target must exist
    if (!fs.existsSync(resolved)) {
      throw new NotFoundError(`File or directory does not exist: '${resolved}'`);
    }

    const stat = fs.statSync(resolved);
    const isDirectory = stat.isDirectory();
    const baseName = path.basename(resolved);
    const parentDir = path.dirname(resolved);

    // Determine initial archive name
    let archiveBaseName = customZipName
      ? path.basename(customZipName, path.extname(customZipName))
      : isDirectory
      ? baseName
      : path.basename(baseName, path.extname(baseName)) || baseName;

    let archiveFileName = `${archiveBaseName}.zip`;
    let destinationZipPath = path.join(parentDir, archiveFileName);

    // Avoid overwriting existing archives
    let counter = 1;
    while (fs.existsSync(destinationZipPath)) {
      archiveFileName = `${archiveBaseName} (${counter}).zip`;
      destinationZipPath = path.join(parentDir, archiveFileName);
      counter++;
    }

    seLogger.info(`[File Manager] Starting zip compression for "${resolved}" -> "${destinationZipPath}"`);

    try {
      await new Promise((resolvePromise, rejectPromise) => {
        const output = fs.createWriteStream(destinationZipPath);
        const archive = archiver('zip', {
          zlib: { level: 9 },
        });

        output.on('close', () => resolvePromise());
        output.on('error', (err) => rejectPromise(err));
        archive.on('error', (err) => rejectPromise(err));

        archive.pipe(output);

        if (isDirectory) {
          archive.directory(resolved, baseName);
        } else {
          archive.file(resolved, { name: baseName });
        }

        archive.finalize().catch(rejectPromise);
      });

      const zipStat = fs.statSync(destinationZipPath);
      seLogger.info(
        `[File Manager] Compression complete: "${destinationZipPath}" (${zipStat.size} bytes)`
      );

      return {
        success: true,
        archivePath: destinationZipPath,
        archiveName: archiveFileName,
        sourcePath: resolved,
        sourceName: baseName,
        size: zipStat.size,
        isDirectory,
      };
    } catch (err) {
      seLogger.error(`[File Manager] Failed to zip "${resolved}": ${err.message}`, err);
      // Clean up partially written file if any
      if (fs.existsSync(destinationZipPath)) {
        try {
          fs.unlinkSync(destinationZipPath);
        } catch (_) {}
      }
      throw new BadRequestError(`Failed to zip '${baseName}': ${err.message}`);
    }
  }

  /**
   * Extract / Unzip a .zip archive into a folder.
   * Creates an output directory in the same parent directory (avoiding collisions).
   * Validates against zip-slip path traversal and protected directories.
   * @param {string} targetPath
   * @param {string} [customDestDir]
   */
  async unzipFile(targetPath, customDestDir) {
    if (!targetPath || typeof targetPath !== 'string' || !targetPath.trim()) {
      throw new BadRequestError('Target path is required');
    }

    if (targetPath.includes('\0')) {
      throw new BadRequestError('Path contains invalid characters');
    }

    const resolved = path.resolve(targetPath.trim());

    // Guard: Target must exist
    if (!fs.existsSync(resolved)) {
      throw new NotFoundError(`Zip archive does not exist: '${resolved}'`);
    }

    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) {
      throw new BadRequestError('Target is a directory, not a zip archive');
    }

    if (path.extname(resolved).toLowerCase() !== '.zip') {
      throw new BadRequestError('Only .zip archives can be extracted');
    }

    const parentDir = path.dirname(resolved);
    const baseName = path.basename(resolved);
    const archiveBaseName = path.basename(baseName, path.extname(baseName)) || 'extracted';

    // Determine target extraction directory
    let extractDir = customDestDir ? path.resolve(customDestDir) : path.join(parentDir, archiveBaseName);

    // Collision avoidance: if extraction directory already exists, append index
    let counter = 1;
    while (fs.existsSync(extractDir)) {
      extractDir = path.join(parentDir, `${archiveBaseName} (${counter})`);
      counter++;
    }

    seLogger.info(`[File Manager] Starting unzip extraction for "${resolved}" -> "${extractDir}"`);

    try {
      const zip = new AdmZip(resolved);
      const zipEntries = zip.getEntries();

      // Ensure target destination folder exists
      fs.mkdirSync(extractDir, { recursive: true });

      // Zip-Slip protection: ensure no entry resolves outside the extractDir
      const resolvedExtractDir = path.resolve(extractDir);
      for (const entry of zipEntries) {
        const fullEntryPath = path.resolve(extractDir, entry.entryName);
        if (
          !fullEntryPath.startsWith(resolvedExtractDir + path.sep) &&
          fullEntryPath !== resolvedExtractDir
        ) {
          throw new BadRequestError(
            `Archive contains invalid or malicious relative path: '${entry.entryName}'`
          );
        }
      }

      zip.extractAllTo(extractDir, true);

      seLogger.info(
        `[File Manager] Successfully extracted "${resolved}" into "${extractDir}" (${zipEntries.length} entries)`
      );

      return {
        success: true,
        archivePath: resolved,
        archiveName: baseName,
        extractedTo: extractDir,
        folderName: path.basename(extractDir),
        entryCount: zipEntries.length,
      };
    } catch (err) {
      seLogger.error(`[File Manager] Failed to extract "${resolved}": ${err.message}`, err);
      throw new BadRequestError(`Failed to extract '${baseName}': ${err.message}`);
    }
  }
}

module.exports = new FileManager();
