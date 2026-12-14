/**
 * File System Manager
 * Centralized manager for browsing, compressing, extracting, and deleting files on Raspberry Pi.
 * Enforces strict allowed-root, symlink, system-directory, and ZIP extraction safety guards.
 * Raspberry Pi Task Manager — Scheduling Engine
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const archiver = require('archiver');
const AdmZip = require('adm-zip');
const securityConfig = require('../../../config/security.config');
const dbConfig = require('../../../config/database.config');
const { seLogger } = require('../../../shared/logger/engineLogger');
const { NotFoundError, BadRequestError, ForbiddenError } = require('../../../shared/errors/AppError');

// Protected system directories that can never be read, zipped, extracted into, or deleted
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

const MAX_ZIP_ARCHIVE_BYTES = 100 * 1024 * 1024; // 100 MB
const MAX_ZIP_UNCOMPRESSED_BYTES = 256 * 1024 * 1024; // 256 MB
const MAX_ZIP_ENTRIES = 2000;

const BACKEND_ROOT_DIR = path.resolve(__dirname, '../../..');

class FileManager {
  /**
   * Normalize path comparison for current OS
   */
  _normalizeForCompare(p) {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }

  /**
   * Check whether target is equal to or inside baseDir
   */
  _isWithinDir(targetPath, baseDir) {
    const t = this._normalizeForCompare(targetPath);
    const b = this._normalizeForCompare(baseDir);
    if (t === b) return true;
    const prefix = b.endsWith(path.sep) ? b : b + path.sep;
    return t.startsWith(prefix);
  }

  /**
   * Canonicalize an existing or non-existing path by resolving symlinks on its deepest existing ancestor
   */
  _resolveRealPath(targetPath) {
    const resolved = path.resolve(targetPath);
    if (fs.existsSync(resolved)) {
      return fs.realpathSync(resolved);
    }

    const missingSegments = [];
    let cursor = resolved;
    while (!fs.existsSync(cursor)) {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      missingSegments.unshift(path.basename(cursor));
      cursor = parent;
    }

    const realAncestor = fs.realpathSync(cursor);
    return path.join(realAncestor, ...missingSegments);
  }

  /**
   * Canonical list of allowed storage root directories
   */
  _getAllowedRoots() {
    const configured = Array.isArray(securityConfig.allowedStorageDirs) && securityConfig.allowedStorageDirs.length > 0
      ? securityConfig.allowedStorageDirs
      : [os.homedir(), os.tmpdir()];

    const roots = new Set();
    for (const dir of configured) {
      try {
        const resolved = path.resolve(dir);
        roots.add(fs.existsSync(resolved) ? fs.realpathSync(resolved) : resolved);
      } catch (_) {
        roots.add(path.resolve(dir));
      }
    }
    return Array.from(roots);
  }

  _isWithinAllowedRoots(targetPath) {
    return this._getAllowedRoots().some((root) => this._isWithinDir(targetPath, root));
  }

  _isAllowedRootItself(targetPath) {
    const norm = this._normalizeForCompare(targetPath);
    return this._getAllowedRoots().some((root) => this._normalizeForCompare(root) === norm);
  }

  /**
   * Check whether any path segment is a sensitive directory or file (e.g. .ssh, .env, .git)
   */
  _hasSensitiveSegment(targetPath) {
    const segments = path.resolve(targetPath).split(path.sep).filter(Boolean);
    return segments.some((seg) => {
      const lower = seg.toLowerCase();
      return SENSITIVE_NAMES.has(lower) || lower === '.env' || lower.startsWith('.env.');
    });
  }

  /**
   * Check whether a path targets protected OS directories, application source, DB files, or secrets
   */
  _isProtectedPath(targetPath, { allowAppAncestor = false } = {}) {
    const resolved = path.resolve(targetPath);
    const parsed = path.parse(resolved);

    if (resolved === parsed.root) {
      return 'Root filesystem path is protected';
    }

    if (this._hasSensitiveSegment(resolved)) {
      return `'${path.basename(resolved)}' is inside a protected sensitive path`;
    }

    // Linux protected OS directories and all descendants
    const normalizedPosix = resolved.replace(/\\/g, '/');
    for (const prot of PROTECTED_SYSTEM_DIRS_LINUX) {
      if (prot === '/') continue;
      if (normalizedPosix === prot || normalizedPosix.startsWith(prot + '/')) {
        return `System directory '${resolved}' is protected`;
      }
    }

    // Windows protected OS directories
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
        lower === userDir
      ) {
        return `Protected Windows system directory '${resolved}' cannot be accessed`;
      }
    }

    // Protect backend application directory (both __dirname root and process.cwd()) and descendants (and ancestors for mutations)
    const cwdDir = path.resolve(process.cwd());
    for (const appRoot of [BACKEND_ROOT_DIR, cwdDir]) {
      if (this._isWithinDir(resolved, appRoot) || (!allowAppAncestor && this._isWithinDir(appRoot, resolved))) {
        return 'Application directory or parent/child directory is protected';
      }
    }

    // Protect SQLite database file, its parent data directory, and WAL/SHM files
    if (dbConfig && dbConfig.dbPath && dbConfig.dbPath !== ':memory:') {
      const dbBase = path.resolve(dbConfig.dbPath);
      const dbDir = path.dirname(dbBase);
      if (
        this._isWithinDir(resolved, dbDir) ||
        (!allowAppAncestor && this._isWithinDir(dbDir, resolved)) ||
        this._normalizeForCompare(resolved).startsWith(this._normalizeForCompare(dbBase))
      ) {
        return 'Database directory and files are protected';
      }
    }

    return null;
  }

  /**
   * Validate a path against allowed roots, symlink escape, and protected paths.
   */
  _assertSafeStoragePath(rawPath, { allowRootItself = false, allowNonExistent = false, allowAppAncestor = false } = {}) {
    if (!rawPath || typeof rawPath !== 'string' || !rawPath.trim()) {
      throw new BadRequestError('Target path is required');
    }

    if (rawPath.includes('\0')) {
      throw new BadRequestError('Path contains invalid characters');
    }

    const lexical = path.resolve(rawPath.trim());
    const lexicalReason = this._isProtectedPath(lexical, { allowAppAncestor });
    if (lexicalReason) {
      throw new ForbiddenError(lexicalReason);
    }

    // Check symlink parent and target canonicalization
    const parentReal = this._resolveRealPath(path.dirname(lexical));
    const parentCandidate = path.join(parentReal, path.basename(lexical));
    if (!this._isWithinAllowedRoots(parentCandidate)) {
      throw new ForbiddenError(`Access denied: '${lexical}' is outside permitted storage directories`);
    }

    let realResolved = parentCandidate;
    let exists = false;
    try {
      const lstat = fs.lstatSync(lexical);
      exists = true;
      if (lstat.isSymbolicLink()) {
        // Resolve symlink target; if dangling, reject
        try {
          realResolved = fs.realpathSync(lexical);
        } catch (_) {
          throw new ForbiddenError('Broken or escaping symbolic links are not permitted');
        }
      } else {
        realResolved = fs.realpathSync(lexical);
      }
    } catch (err) {
      if (err instanceof ForbiddenError) throw err;
      if (!allowNonExistent) {
        throw new NotFoundError(`File or directory does not exist: '${lexical}'`);
      }
      realResolved = this._resolveRealPath(lexical);
    }

    if (!this._isWithinAllowedRoots(realResolved)) {
      throw new ForbiddenError(`Access denied: '${lexical}' resolves outside permitted storage directories`);
    }

    const realReason = this._isProtectedPath(realResolved, { allowAppAncestor });
    if (realReason) {
      throw new ForbiddenError(realReason);
    }

    if (!allowRootItself && this._isAllowedRootItself(realResolved)) {
      throw new ForbiddenError('Permitted root directory itself cannot be modified or deleted');
    }

    return { lexical, realResolved, exists };
  }

  /**
   * Validate that a file path is a safe, readable regular file within permitted storage boundaries.
   * Used by Bluetooth OBEX sendFile to prevent arbitrary file exfiltration.
   */
  validateAccessibleFile(filePath) {
    const { realResolved } = this._assertSafeStoragePath(filePath, {
      allowRootItself: false,
      allowNonExistent: false,
    });
    const stat = fs.statSync(realResolved);
    if (!stat.isFile()) {
      throw new BadRequestError('Target path is not a regular file');
    }
    return { path: realResolved, size: stat.size };
  }

  /**
   * Browse files and directories within permitted storage roots.
   * @param {string} [targetDir] - Directory path to browse (defaults to user homedir)
   */
  async browseFiles(targetDir) {
    const home = this._resolveRealPath(os.homedir());
    let resolved = home;

    if (targetDir && typeof targetDir === 'string' && targetDir.trim()) {
      if (targetDir.includes('\0')) {
        throw new BadRequestError('Path contains invalid characters');
      }

      const candidate = path.resolve(targetDir.trim());
      const protectedReason = this._isProtectedPath(candidate, { allowAppAncestor: true });
      if (protectedReason) {
        throw new ForbiddenError(protectedReason);
      }

      if (fs.existsSync(candidate)) {
        const { realResolved } = this._assertSafeStoragePath(candidate, {
          allowRootItself: true,
          allowNonExistent: false,
          allowAppAncestor: true,
        });
        resolved = realResolved;

        try {
          const stat = fs.statSync(resolved);
          if (!stat.isDirectory()) {
            resolved = path.dirname(resolved);
            this._assertSafeStoragePath(resolved, {
              allowRootItself: true,
              allowNonExistent: false,
              allowAppAncestor: true,
            });
          }
        } catch (err) {
          if (err instanceof ForbiddenError) throw err;
          resolved = home;
        }
      } else {
        // Fallback to home if a non-protected path doesn't exist
        resolved = home;
      }
    }

    const items = [];

    try {
      const entries = fs.readdirSync(resolved, { withFileTypes: true });

      for (const entry of entries) {
        if (SENSITIVE_NAMES.has(entry.name)) continue;
        if (entry.name.startsWith('.') && entry.name !== '.config') continue;

        const fullPath = path.join(resolved, entry.name);
        try {
          const lstat = fs.lstatSync(fullPath);

          // Resolve symlinks and skip if dangling, escaping allowed roots, or pointing to protected paths
          let realEntryPath = fullPath;
          if (lstat.isSymbolicLink()) {
            realEntryPath = fs.realpathSync(fullPath);
            if (!this._isWithinAllowedRoots(realEntryPath) || this._isProtectedPath(realEntryPath)) {
              continue;
            }
          }

          if (this._isProtectedPath(realEntryPath)) {
            continue;
          }

          const itemStat = fs.statSync(realEntryPath);
          const isDir = itemStat.isDirectory();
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
      if (err.code === 'EACCES' || err.code === 'EPERM') {
        throw new ForbiddenError(`Permission denied reading '${resolved}': ${err.message}`);
      }
    }

    // Sort: directories first (alphabetical), then files (alphabetical)
    items.sort((a, b) => {
      if (a.type !== b.type) {
        return a.type === 'directory' ? -1 : 1;
      }
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });

    const parsedPath = path.parse(resolved);
    const parentCandidate = resolved === parsedPath.root ? null : path.dirname(resolved);
    const parent =
      parentCandidate &&
      this._isWithinAllowedRoots(parentCandidate) &&
      !this._isProtectedPath(parentCandidate, { allowAppAncestor: true })
        ? parentCandidate
        : null;

    return {
      currentPath: resolved,
      parentPath: parent,
      homePath: home,
      items,
      count: items.length,
    };
  }

  /**
   * Delete a file or directory safely within permitted storage boundaries.
   * @param {string} targetPath
   */
  async deleteFile(targetPath) {
    if (!targetPath || typeof targetPath !== 'string' || !targetPath.trim()) {
      throw new BadRequestError('Target path is required');
    }

    if (targetPath.includes('\0')) {
      throw new BadRequestError('Path contains invalid characters');
    }

    const lexical = path.resolve(targetPath.trim());
    const lexicalReason = this._isProtectedPath(lexical);
    if (lexicalReason) {
      throw new ForbiddenError(lexicalReason);
    }

    if (lexical === path.resolve(os.homedir()) || this._isAllowedRootItself(lexical)) {
      throw new ForbiddenError('Permitted root directory cannot be deleted');
    }

    let lstat;
    try {
      lstat = fs.lstatSync(lexical);
    } catch (_) {
      throw new NotFoundError(`File or directory does not exist: '${lexical}'`);
    }

    // Validate canonical parent directory (prevents symlinked parent traversal)
    const realParent = this._resolveRealPath(path.dirname(lexical));
    const canonicalLexical = path.join(realParent, path.basename(lexical));
    if (!this._isWithinAllowedRoots(canonicalLexical)) {
      throw new ForbiddenError('Target path is outside permitted storage boundaries');
    }
    const parentReason = this._isProtectedPath(canonicalLexical);
    if (parentReason) {
      throw new ForbiddenError(parentReason);
    }

    const baseName = path.basename(lexical);

    // If symlink, check target boundary if resolvable and only unlink the symlink itself
    if (lstat.isSymbolicLink()) {
      try {
        const realTarget = fs.realpathSync(lexical);
        if (!this._isWithinAllowedRoots(realTarget) || this._isProtectedPath(realTarget)) {
          throw new ForbiddenError('Cannot operate on symbolic link pointing outside permitted boundaries');
        }
      } catch (err) {
        if (err instanceof ForbiddenError) throw err;
      }

      fs.unlinkSync(lexical);
      seLogger.info(`[File Manager] Deleted symlink "${lexical}"`);
      return {
        success: true,
        path: lexical,
        name: baseName,
        isDirectory: false,
      };
    }

    const realResolved = fs.realpathSync(lexical);
    if (!this._isWithinAllowedRoots(realResolved) || this._isAllowedRootItself(realResolved)) {
      throw new ForbiddenError('Target resolves outside permitted storage boundaries');
    }
    const realReason = this._isProtectedPath(realResolved);
    if (realReason) {
      throw new ForbiddenError(realReason);
    }

    const stat = fs.statSync(realResolved);
    const isDirectory = stat.isDirectory();

    try {
      if (isDirectory) {
        fs.rmSync(realResolved, { recursive: true, force: true });
        seLogger.info(`[File Manager] Deleted directory "${realResolved}"`);
      } else {
        fs.unlinkSync(realResolved);
        seLogger.info(`[File Manager] Deleted file "${realResolved}"`);
      }

      return {
        success: true,
        path: realResolved,
        name: baseName,
        isDirectory,
      };
    } catch (err) {
      seLogger.error(`[File Manager] Failed to delete "${realResolved}": ${err.message}`, err);
      throw new BadRequestError(`Failed to delete '${baseName}': ${err.message}`);
    }
  }

  /**
   * Recursively append directory entries to an archiver instance without following symlinks
   * or including protected/sensitive files.
   */
  _appendSafeDirectoryToArchive(archive, dirPath, archivePrefix) {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (SENSITIVE_NAMES.has(entry.name)) continue;
      if (entry.name.toLowerCase().startsWith('.env.')) continue;

      const fullEntryPath = path.join(dirPath, entry.name);
      const entryArchiveName = path.posix.join(archivePrefix, entry.name);

      const lstat = fs.lstatSync(fullEntryPath);
      if (lstat.isSymbolicLink()) {
        // Never follow symlinks when archiving directories
        continue;
      }

      if (this._isProtectedPath(fullEntryPath)) {
        continue;
      }

      if (lstat.isDirectory()) {
        archive.append(null, { name: entryArchiveName + '/' });
        this._appendSafeDirectoryToArchive(archive, fullEntryPath, entryArchiveName);
      } else if (lstat.isFile()) {
        archive.file(fullEntryPath, { name: entryArchiveName });
      }
    }
  }

  /**
   * Compress (zip) a file or directory into a standard .zip archive.
   * @param {string} targetPath
   * @param {string} [customZipName]
   */
  async zipFile(targetPath, customZipName) {
    const { realResolved: resolved } = this._assertSafeStoragePath(targetPath, {
      allowRootItself: false,
      allowNonExistent: false,
    });

    const stat = fs.statSync(resolved);
    const isDirectory = stat.isDirectory();
    const baseName = path.basename(resolved);
    const parentDir = path.dirname(resolved);

    // Sanitize custom archive name (prevent traversal or hidden files)
    let archiveBaseName;
    if (customZipName) {
      const cleanName = String(customZipName).trim();
      if (
        !cleanName ||
        cleanName.includes('/') ||
        cleanName.includes('\\') ||
        cleanName.includes('\0') ||
        cleanName.includes('..') ||
        cleanName.startsWith('.')
      ) {
        throw new BadRequestError('Invalid archive name');
      }
      archiveBaseName = path.basename(cleanName, path.extname(cleanName));
      if (!archiveBaseName || archiveBaseName === '.' || archiveBaseName === '..') {
        throw new BadRequestError('Invalid archive name');
      }
    } else {
      archiveBaseName = isDirectory
        ? baseName
        : path.basename(baseName, path.extname(baseName)) || baseName;
    }

    let archiveFileName = `${archiveBaseName}.zip`;
    let destinationZipPath = path.join(parentDir, archiveFileName);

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
          this._appendSafeDirectoryToArchive(archive, resolved, baseName);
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
      if (fs.existsSync(destinationZipPath)) {
        try {
          fs.unlinkSync(destinationZipPath);
        } catch (_) {}
      }
      throw new BadRequestError(`Failed to zip '${baseName}': ${err.message}`);
    }
  }

  /**
   * Extract / Unzip a .zip archive into a folder within permitted storage roots.
   * Validates against zip-slip traversal, symlink entries, sensitive filenames, and zip bombs.
   * @param {string} targetPath
   * @param {string} [customDestDir]
   */
  async unzipFile(targetPath, customDestDir) {
    const { realResolved: resolved } = this._assertSafeStoragePath(targetPath, {
      allowRootItself: false,
      allowNonExistent: false,
    });

    const stat = fs.statSync(resolved);
    if (stat.isDirectory() || !stat.isFile()) {
      throw new BadRequestError('Target is not a regular zip archive');
    }

    if (path.extname(resolved).toLowerCase() !== '.zip') {
      throw new BadRequestError('Only .zip archives can be extracted');
    }

    if (stat.size > MAX_ZIP_ARCHIVE_BYTES) {
      throw new BadRequestError('Zip archive exceeds maximum allowed size');
    }

    const parentDir = path.dirname(resolved);
    const baseName = path.basename(resolved);
    const archiveBaseName = path.basename(baseName, path.extname(baseName)) || 'extracted';

    let extractDir;
    if (customDestDir) {
      const validatedDest = this._assertSafeStoragePath(customDestDir, {
        allowRootItself: false,
        allowNonExistent: true,
      });
      extractDir = validatedDest.realResolved;
    } else {
      extractDir = path.join(parentDir, archiveBaseName);
    }

    const extractBaseParent = path.dirname(extractDir);
    const extractBaseName = path.basename(extractDir);
    let counter = 1;
    while (fs.existsSync(extractDir)) {
      extractDir = path.join(extractBaseParent, `${extractBaseName} (${counter})`);
      counter++;
    }

    seLogger.info(`[File Manager] Starting unzip extraction for "${resolved}" -> "${extractDir}"`);

    let createdDir = false;
    try {
      const zip = new AdmZip(resolved);
      const zipEntries = zip.getEntries();

      if (zipEntries.length > MAX_ZIP_ENTRIES) {
        throw new BadRequestError(`Archive contains too many entries (max ${MAX_ZIP_ENTRIES})`);
      }

      const resolvedExtractDir = path.resolve(extractDir);
      let totalUncompressedSize = 0;

      for (const entry of zipEntries) {
        const entryName = entry.entryName || '';

        if (entryName.includes('\0') || entryName.startsWith('/') || entryName.startsWith('\\') || /^[A-Za-z]:/.test(entryName)) {
          throw new BadRequestError(`Archive contains invalid entry path: '${entryName}'`);
        }

        // Reject symlink entries (POSIX S_IFLNK = 0o120000 in upper 16 bits of external attributes)
        const unixMode = (entry.header && entry.header.attr ? (entry.header.attr >>> 16) : 0) & 0o170000;
        if (unixMode === 0o120000) {
          throw new BadRequestError(`Archive contains disallowed symbolic link entry: '${entryName}'`);
        }

        // Reject sensitive path segments or parent traversal inside archive
        const entrySegments = entryName.split(/[/\\]+/).filter(Boolean);
        if (entrySegments.includes('..')) {
          throw new BadRequestError(`Archive contains invalid traversal segment: '${entryName}'`);
        }
        if (entrySegments.some((seg) => SENSITIVE_NAMES.has(seg.toLowerCase()) || seg.toLowerCase().startsWith('.env.'))) {
          throw new BadRequestError(`Archive contains protected path segment: '${entryName}'`);
        }

        totalUncompressedSize += (entry.header && entry.header.size) || 0;
        if (totalUncompressedSize > MAX_ZIP_UNCOMPRESSED_BYTES) {
          throw new BadRequestError('Archive uncompressed size exceeds maximum allowed limit');
        }

        const fullEntryPath = path.resolve(resolvedExtractDir, entryName);
        if (
          !this._isWithinDir(fullEntryPath, resolvedExtractDir)
        ) {
          throw new BadRequestError(
            `Archive contains invalid or malicious relative path: '${entryName}'`
          );
        }
      }

      fs.mkdirSync(extractDir, { recursive: true });
      createdDir = true;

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
      if (createdDir && fs.existsSync(extractDir)) {
        try {
          fs.rmSync(extractDir, { recursive: true, force: true });
        } catch (_) {}
      }
      seLogger.error(`[File Manager] Failed to extract "${resolved}": ${err.message}`, err);
      throw new BadRequestError(`Failed to extract '${baseName}': ${err.message}`);
    }
  }
}

module.exports = new FileManager();
