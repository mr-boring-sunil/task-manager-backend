/**
 * File Manager Unit Tests
 * Raspberry Pi Task Manager — Scheduling Engine
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const fileManager = require('../../../engines/scheduling-engine/managers/file.manager');
const { ForbiddenError, NotFoundError, BadRequestError } = require('../../../shared/errors/AppError');

describe('File Manager Unit Tests', () => {
  const testDir = path.join(os.tmpdir(), `tm-test-filemanager-${Date.now()}`);
  const testSubDir = path.join(testDir, 'subdir');
  const testFile1 = path.join(testDir, 'sample.txt');
  const testFile2 = path.join(testSubDir, 'nested.json');

  beforeAll(() => {
    fs.mkdirSync(testSubDir, { recursive: true });
    fs.writeFileSync(testFile1, 'Hello World', 'utf8');
    fs.writeFileSync(testFile2, JSON.stringify({ test: true }), 'utf8');
  });

  afterAll(() => {
    try {
      if (fs.existsSync(testDir)) {
        fs.rmSync(testDir, { recursive: true, force: true });
      }
    } catch (_) {}
  });

  describe('browseFiles', () => {
    it('returns current directory, parent path, and item listing', async () => {
      const result = await fileManager.browseFiles(testDir);
      expect(result).toHaveProperty('currentPath');
      expect(result).toHaveProperty('items');
      expect(Array.isArray(result.items)).toBe(true);

      const subDirItem = result.items.find((item) => item.name === 'subdir');
      const fileItem = result.items.find((item) => item.name === 'sample.txt');

      expect(subDirItem).toBeDefined();
      expect(subDirItem.type).toBe('directory');

      expect(fileItem).toBeDefined();
      expect(fileItem.type).toBe('file');
      expect(fileItem.extension).toBe('txt');
      expect(fileItem.size).toBeGreaterThan(0);
    });

    it('falls back to home directory if path does not exist', async () => {
      const result = await fileManager.browseFiles('/non/existent/path/9999999');
      expect(result.currentPath).toBe(os.homedir());
    });
  });

  describe('deleteFile', () => {
    it('rejects empty or whitespace-only path with BadRequestError', async () => {
      await expect(fileManager.deleteFile('')).rejects.toThrow(BadRequestError);
      await expect(fileManager.deleteFile('   ')).rejects.toThrow(BadRequestError);
    });

    it('rejects null bytes in path with BadRequestError', async () => {
      await expect(fileManager.deleteFile('/test\0/file.txt')).rejects.toThrow(BadRequestError);
    });

    it('rejects deleting root directory with ForbiddenError', async () => {
      const rootPath = path.parse(process.cwd()).root;
      await expect(fileManager.deleteFile(rootPath)).rejects.toThrow(ForbiddenError);
    });

    it('rejects deleting protected sensitive names like .git or .env with ForbiddenError', async () => {
      const sensitivePath = path.join(testDir, '.git');
      await expect(fileManager.deleteFile(sensitivePath)).rejects.toThrow(ForbiddenError);
    });

    it('rejects non-existent file with NotFoundError', async () => {
      const nonExistent = path.join(testDir, 'does-not-exist.xyz');
      await expect(fileManager.deleteFile(nonExistent)).rejects.toThrow(NotFoundError);
    });

    it('successfully deletes a file', async () => {
      const tempToDelete = path.join(testDir, 'to-delete.txt');
      fs.writeFileSync(tempToDelete, 'delete me', 'utf8');
      expect(fs.existsSync(tempToDelete)).toBe(true);

      const res = await fileManager.deleteFile(tempToDelete);
      expect(res.success).toBe(true);
      expect(res.name).toBe('to-delete.txt');
      expect(res.isDirectory).toBe(false);
      expect(fs.existsSync(tempToDelete)).toBe(false);
    });

    it('successfully deletes an empty or non-empty directory', async () => {
      const folderToDelete = path.join(testDir, 'folder-to-delete');
      fs.mkdirSync(folderToDelete, { recursive: true });
      fs.writeFileSync(path.join(folderToDelete, 'inner.txt'), 'inside', 'utf8');
      expect(fs.existsSync(folderToDelete)).toBe(true);

      const res = await fileManager.deleteFile(folderToDelete);
      expect(res.success).toBe(true);
      expect(res.isDirectory).toBe(true);
      expect(fs.existsSync(folderToDelete)).toBe(false);
    });
  });

  describe('zipFile', () => {
    it('rejects empty or whitespace-only path with BadRequestError', async () => {
      await expect(fileManager.zipFile('')).rejects.toThrow(BadRequestError);
      await expect(fileManager.zipFile('   ')).rejects.toThrow(BadRequestError);
    });

    it('rejects null bytes with BadRequestError', async () => {
      await expect(fileManager.zipFile('/test\0/file.txt')).rejects.toThrow(BadRequestError);
    });

    it('rejects root directory with ForbiddenError', async () => {
      const rootPath = path.parse(process.cwd()).root;
      await expect(fileManager.zipFile(rootPath)).rejects.toThrow(ForbiddenError);
    });

    it('rejects non-existent file with NotFoundError', async () => {
      const nonExistent = path.join(testDir, 'ghost-file.txt');
      await expect(fileManager.zipFile(nonExistent)).rejects.toThrow(NotFoundError);
    });

    it('successfully zips a single file and creates a .zip archive', async () => {
      const sourceFile = path.join(testDir, 'zip-source.txt');
      fs.writeFileSync(sourceFile, 'Content to compress', 'utf8');

      const res = await fileManager.zipFile(sourceFile);
      expect(res.success).toBe(true);
      expect(res.archiveName).toBe('zip-source.zip');
      expect(fs.existsSync(res.archivePath)).toBe(true);
      expect(res.size).toBeGreaterThan(0);
      expect(res.isDirectory).toBe(false);
    });

    it('creates an incremented archive name if zip file already exists', async () => {
      const sourceFile = path.join(testDir, 'zip-source.txt');
      const res = await fileManager.zipFile(sourceFile);
      expect(res.success).toBe(true);
      expect(res.archiveName).toBe('zip-source (1).zip');
      expect(fs.existsSync(res.archivePath)).toBe(true);
    });

    it('successfully zips a directory', async () => {
      const sourceFolder = path.join(testDir, 'folder-to-zip');
      fs.mkdirSync(sourceFolder, { recursive: true });
      fs.writeFileSync(path.join(sourceFolder, 'a.txt'), 'AAA', 'utf8');

      const res = await fileManager.zipFile(sourceFolder);
      expect(res.success).toBe(true);
      expect(res.archiveName).toBe('folder-to-zip.zip');
      expect(fs.existsSync(res.archivePath)).toBe(true);
      expect(res.size).toBeGreaterThan(0);
      expect(res.isDirectory).toBe(true);
    });
  });

  describe('unzipFile', () => {
    it('rejects empty path with BadRequestError', async () => {
      await expect(fileManager.unzipFile('')).rejects.toThrow(BadRequestError);
    });

    it('rejects non-existent file with NotFoundError', async () => {
      await expect(fileManager.unzipFile(path.join(testDir, 'missing.zip'))).rejects.toThrow(NotFoundError);
    });

    it('rejects a file that is not a .zip archive with BadRequestError', async () => {
      await expect(fileManager.unzipFile(testFile1)).rejects.toThrow(BadRequestError);
    });

    it('successfully extracts a .zip archive into a folder', async () => {
      const sourceFile = path.join(testDir, 'source-to-unzip.txt');
      fs.writeFileSync(sourceFile, 'Extracted text content', 'utf8');
      const zipRes = await fileManager.zipFile(sourceFile);

      const unzipRes = await fileManager.unzipFile(zipRes.archivePath);
      expect(unzipRes.success).toBe(true);
      expect(fs.existsSync(unzipRes.extractedTo)).toBe(true);
      expect(fs.existsSync(path.join(unzipRes.extractedTo, 'source-to-unzip.txt'))).toBe(true);
    });

    it('rejects extraction to customDestDir outside permitted storage boundaries', async () => {
      const sourceFile = path.join(testDir, 'boundary-test.txt');
      fs.writeFileSync(sourceFile, 'hello', 'utf8');
      const zipRes = await fileManager.zipFile(sourceFile);

      const outsideDest = path.resolve(process.cwd(), 'forbidden-extract-dir');
      await expect(fileManager.unzipFile(zipRes.archivePath, outsideDest)).rejects.toThrow(ForbiddenError);
    });

    it('rejects Zip-Slip traversal entries in malicious archives', async () => {
      const AdmZip = require('adm-zip');
      const maliciousZip = path.join(testDir, 'zipslip.zip');
      const zip = new AdmZip();
      zip.addFile('evil.txt', Buffer.from('pwned'));
      zip.getEntries()[0].entryName = '../../evil.txt';
      zip.writeZip(maliciousZip);

      await expect(fileManager.unzipFile(maliciousZip)).rejects.toThrow(BadRequestError);
    });

    it('rejects symbolic link entries in archives', async () => {
      const AdmZip = require('adm-zip');
      const symlinkZip = path.join(testDir, 'symlink.zip');
      const zip = new AdmZip();
      zip.addFile('link.txt', Buffer.from('/etc/passwd'));
      const entry = zip.getEntries()[0];
      // Set POSIX S_IFLNK (0120000 << 16)
      entry.header.attr = (0o120777 << 16) >>> 0;
      zip.writeZip(symlinkZip);

      await expect(fileManager.unzipFile(symlinkZip)).rejects.toThrow(BadRequestError);
    });
  });

  describe('Path & Symlink Boundaries', () => {
    it('blocks browsing and deletion of backend app directory and protected OS paths', async () => {
      const appServerFile = path.resolve(process.cwd(), 'server.js');
      const osProtectedDir =
        process.platform === 'win32'
          ? path.join(process.env.WINDIR || 'C:\\Windows', 'System32')
          : '/etc/systemd';
      const osProtectedFile =
        process.platform === 'win32'
          ? path.join(process.env.WINDIR || 'C:\\Windows', 'win.ini')
          : '/etc/passwd';

      await expect(fileManager.browseFiles(process.cwd())).rejects.toThrow(ForbiddenError);
      await expect(fileManager.deleteFile(appServerFile)).rejects.toThrow(ForbiddenError);
      await expect(fileManager.browseFiles(osProtectedDir)).rejects.toThrow(ForbiddenError);
      await expect(fileManager.deleteFile(osProtectedFile)).rejects.toThrow(ForbiddenError);
    });

    it('allows browsing parent of backend directory while hiding backend app folder and blocking mutations on parent', async () => {
      const securityConfig = require('../../../config/security.config');
      const appParentDir = path.dirname(process.cwd());
      const appFolderName = path.basename(process.cwd());
      const origStorageDirs = securityConfig.allowedStorageDirs;
      securityConfig.allowedStorageDirs = [...origStorageDirs, appParentDir];

      try {
        const res = await fileManager.browseFiles(appParentDir);
        expect(res.currentPath).toBe(fs.realpathSync(appParentDir));
        expect(res.items.find((i) => i.name === appFolderName)).toBeUndefined();
        await expect(fileManager.deleteFile(appParentDir)).rejects.toThrow(ForbiddenError);
        await expect(fileManager.zipFile(appParentDir)).rejects.toThrow(ForbiddenError);
      } finally {
        securityConfig.allowedStorageDirs = origStorageDirs;
      }
    });

    it('does not mark /media or /mnt mounts as OS-protected paths', () => {
      expect(fileManager._isProtectedPath('/media/usb-drive')).toBeNull();
      expect(fileManager._isProtectedPath('/mnt/external')).toBeNull();
    });

    it('blocks symlinks escaping allowed storage boundaries', async () => {
      const escapingLink = path.join(testDir, 'escape-link');
      const outsideTarget = path.resolve(process.cwd(), 'package.json');
      try {
        fs.symlinkSync(outsideTarget, escapingLink);
      } catch (_) {
        // Windows without developer mode / symlink privilege may throw EPERM
        return;
      }

      await expect(() => fileManager.validateAccessibleFile(escapingLink)).toThrow(ForbiddenError);
      await expect(fileManager.zipFile(escapingLink)).rejects.toThrow(ForbiddenError);
    });
  });
});
