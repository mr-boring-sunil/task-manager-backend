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
});
