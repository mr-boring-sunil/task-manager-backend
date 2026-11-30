/**
 * Storage & File Explorer REST API End-to-End Tests
 * Raspberry Pi Task Manager — Unified Backend
 */

process.env.SECURITY_DEV_MODE = 'false';
process.env.NODE_ENV = 'test';

const request = require('supertest');
const fs = require('fs');
const path = require('path');
const os = require('os');
const createApp = require('../../app');
const dse = require('../../engines/database-security-engine');
const se = require('../../engines/scheduling-engine');
const cee = require('../../engines/communication-execution-engine');

const TEST_API_KEY = 'dev-task-manager-key-change-in-production';

describe('Storage & File Explorer REST API End-to-End', () => {
  let app;
  let testDir;
  let sampleFile;

  beforeAll(async () => {
    await dse.init(':memory:');
    await se.init();
    await cee.init(se.interface, dse.interface);
    app = createApp();

    testDir = path.join(os.tmpdir(), `tm-storage-e2e-${Date.now()}`);
    fs.mkdirSync(testDir, { recursive: true });
    sampleFile = path.join(testDir, 'sample-e2e.txt');
    fs.writeFileSync(sampleFile, 'E2E file content', 'utf8');
  });

  afterAll(() => {
    try {
      if (fs.existsSync(testDir)) {
        fs.rmSync(testDir, { recursive: true, force: true });
      }
    } catch (_) {}
    dse.close();
    cee.streamService.closeAll();
  });

  describe('GET /api/v1/storage/files/browse', () => {
    test('returns directory items in optional auth / read mode', async () => {
      const res = await request(app).get('/api/v1/storage/files/browse').expect(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toHaveProperty('currentPath');
      expect(res.body.data).toHaveProperty('items');
    });

    test('returns directory items when authenticated', async () => {
      const res = await request(app)
        .get(`/api/v1/storage/files/browse?path=${encodeURIComponent(testDir)}`)
        .set('x-api-key', TEST_API_KEY)
        .expect(200);

      expect(res.body.success).toBe(true);
      expect(res.body.data).toHaveProperty('currentPath');
      expect(res.body.data).toHaveProperty('items');
      const found = res.body.data.items.find((i) => i.name === 'sample-e2e.txt');
      expect(found).toBeDefined();
      expect(found.type).toBe('file');
      expect(found.extension).toBe('txt');
    });
  });

  describe('DELETE /api/v1/storage/files', () => {
    test('returns 401 when unauthenticated', async () => {
      const res = await request(app)
        .delete('/api/v1/storage/files')
        .send({ path: sampleFile })
        .expect(401);

      expect(res.body.success).toBe(false);
    });

    test('returns 400 when path is missing', async () => {
      const res = await request(app)
        .delete('/api/v1/storage/files')
        .set('x-api-key', TEST_API_KEY)
        .send({})
        .expect(400);

      expect(res.body.success).toBe(false);
    });

    test('returns 403 when trying to delete root path', async () => {
      const rootPath = path.parse(process.cwd()).root;
      const res = await request(app)
        .delete('/api/v1/storage/files')
        .set('x-api-key', TEST_API_KEY)
        .send({ path: rootPath })
        .expect(403);

      expect(res.body.success).toBe(false);
    });

    test('successfully deletes a file and returns success', async () => {
      const fileToDelete = path.join(testDir, 'delete-me.txt');
      fs.writeFileSync(fileToDelete, 'delete this', 'utf8');

      const res = await request(app)
        .delete('/api/v1/storage/files')
        .set('x-api-key', TEST_API_KEY)
        .send({ path: fileToDelete })
        .expect(200);

      expect(res.body.success).toBe(true);
      expect(res.body.data.success).toBe(true);
      expect(res.body.data.name).toBe('delete-me.txt');
      expect(fs.existsSync(fileToDelete)).toBe(false);
    });
  });

  describe('POST /api/v1/storage/files/zip', () => {
    test('returns 401 when unauthenticated', async () => {
      const res = await request(app)
        .post('/api/v1/storage/files/zip')
        .send({ path: sampleFile })
        .expect(401);

      expect(res.body.success).toBe(false);
    });

    test('returns 400 when path is missing', async () => {
      const res = await request(app)
        .post('/api/v1/storage/files/zip')
        .set('x-api-key', TEST_API_KEY)
        .send({})
        .expect(400);

      expect(res.body.success).toBe(false);
    });

    test('returns 403 when trying to zip root path', async () => {
      const rootPath = path.parse(process.cwd()).root;
      const res = await request(app)
        .post('/api/v1/storage/files/zip')
        .set('x-api-key', TEST_API_KEY)
        .send({ path: rootPath })
        .expect(403);

      expect(res.body.success).toBe(false);
    });

    test('successfully zips a file and returns 201 Created with archive info', async () => {
      const fileToZip = path.join(testDir, 'e2e-zip-me.txt');
      fs.writeFileSync(fileToZip, 'compress this e2e file', 'utf8');

      const res = await request(app)
        .post('/api/v1/storage/files/zip')
        .set('x-api-key', TEST_API_KEY)
        .send({ path: fileToZip })
        .expect(201);

      expect(res.body.success).toBe(true);
      expect(res.body.data.success).toBe(true);
      expect(res.body.data.archiveName).toBe('e2e-zip-me.zip');
      expect(fs.existsSync(res.body.data.archivePath)).toBe(true);
      expect(res.body.data.size).toBeGreaterThan(0);
    });
  });

  describe('POST /api/v1/storage/files/unzip', () => {
    test('returns 401 when unauthenticated', async () => {
      const res = await request(app)
        .post('/api/v1/storage/files/unzip')
        .send({ path: sampleFile })
        .expect(401);

      expect(res.body.success).toBe(false);
    });

    test('returns 400 when path is missing', async () => {
      const res = await request(app)
        .post('/api/v1/storage/files/unzip')
        .set('x-api-key', TEST_API_KEY)
        .send({})
        .expect(400);

      expect(res.body.success).toBe(false);
    });

    test('returns 400 when file is not a .zip file', async () => {
      const res = await request(app)
        .post('/api/v1/storage/files/unzip')
        .set('x-api-key', TEST_API_KEY)
        .send({ path: sampleFile })
        .expect(400);

      expect(res.body.success).toBe(false);
    });

    test('successfully extracts a .zip archive and returns 200 OK', async () => {
      // First create a zip
      const fileToZip = path.join(testDir, 'e2e-to-unzip.txt');
      fs.writeFileSync(fileToZip, 'extract this e2e content', 'utf8');

      const zipRes = await request(app)
        .post('/api/v1/storage/files/zip')
        .set('x-api-key', TEST_API_KEY)
        .send({ path: fileToZip })
        .expect(201);

      const archivePath = zipRes.body.data.archivePath;

      // Now extract it
      const unzipRes = await request(app)
        .post('/api/v1/storage/files/unzip')
        .set('x-api-key', TEST_API_KEY)
        .send({ path: archivePath })
        .expect(200);

      expect(unzipRes.body.success).toBe(true);
      expect(unzipRes.body.data.success).toBe(true);
      expect(fs.existsSync(unzipRes.body.data.extractedTo)).toBe(true);
    });
  });
});
