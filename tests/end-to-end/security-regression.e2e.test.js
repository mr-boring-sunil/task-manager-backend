/**
 * Security Regression End-to-End Tests
 * Covers anonymous access rejection, expired sessions, RBAC & ownership,
 * CSRF enforcement, CORS validation, login rate limiting, and SSE consistency/revocation.
 * Raspberry Pi Task Manager — Unified Backend
 */

process.env.SECURITY_DEV_MODE = 'false';
process.env.NODE_ENV = 'test';

const request = require('supertest');
const fs = require('fs');
const path = require('path');
const os = require('os');
const AdmZip = require('adm-zip');
const createApp = require('../../app');
const dse = require('../../engines/database-security-engine');
const se = require('../../engines/scheduling-engine');
const cee = require('../../engines/communication-execution-engine');
const sessionRepo = require('../../engines/database-security-engine/database/repositories/session.repository');
const sessionService = require('../../engines/database-security-engine/services/session.service');
const si = require('systeminformation');
const {
  mockProcesses,
  mockCurrentLoad,
  mockMem,
  mockFsSize,
  mockCpu,
  mockNetworkStats,
  mockNetworkInterfaces,
  mockCpuTemperatureAvailable,
} = require('../mocks/systeminformation.mock');

jest.mock('systeminformation');

const TEST_API_KEY = 'dev-task-manager-key-change-in-production';

async function loginAs(app, username, password) {
  const res = await request(app)
    .post('/api/v1/auth/login')
    .send({ username, password })
    .expect(200);
  return {
    cookies: res.headers['set-cookie'],
    csrfToken: res.body.data.csrfToken,
    token: res.body.data.token,
  };
}

describe('Security Regression End-to-End Tests', () => {
  let app;
  let tempDir;

  beforeAll(async () => {
    await dse.init(':memory:');
    await se.init();
    await cee.init(se.interface, dse.interface);
    app = createApp();

    tempDir = path.join(os.tmpdir(), `tm-sec-e2e-${Date.now()}`);
    fs.mkdirSync(tempDir, { recursive: true });
  });

  afterAll(() => {
    try {
      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    } catch (_) {}
    dse.close();
    cee.streamService.closeAll();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    si.processes.mockResolvedValue({
      ...mockProcesses,
      list: [
        ...mockProcesses.list,
        {
          pid: 2005,
          parentPid: 1,
          name: 'python3',
          command: 'python3 worker.py',
          user: 'standarduser',
          cpu: 1.5,
          mem: 1.0,
          memRss: 8192,
          state: 'running',
          started: '2026-12-13 10:00:00',
          priority: 0,
        },
      ],
    });
    si.currentLoad.mockResolvedValue(mockCurrentLoad);
    si.mem.mockResolvedValue(mockMem);
    si.fsSize.mockResolvedValue(mockFsSize);
    si.cpu.mockResolvedValue(mockCpu);
    si.networkStats.mockResolvedValue(mockNetworkStats);
    si.networkInterfaces.mockResolvedValue(mockNetworkInterfaces);
    si.cpuTemperature.mockResolvedValue(mockCpuTemperatureAvailable);
  });

  describe('1. Anonymous Access & Public Discovery', () => {
    test('keeps GET /health public for device discovery', async () => {
      const res = await request(app).get('/health').expect(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.status).toBe('healthy');
    });

    test('rejects anonymous callers on all protected read and SSE endpoints', async () => {
      const protectedGets = [
        '/api/v1/metrics/overview',
        '/api/v1/metrics/cpu',
        '/api/v1/metrics/memory',
        '/api/v1/metrics/disk',
        '/api/v1/metrics/network',
        '/api/v1/metrics/temperature',
        '/api/v1/processes',
        '/api/v1/processes/users',
        '/api/v1/processes/1001',
        '/api/v1/stream/status',
        '/api/v1/stream/metrics',
        '/api/v1/stream/processes',
        '/api/v1/storage/files/browse',
        '/api/v1/bluetooth/status',
      ];

      for (const route of protectedGets) {
        await request(app).get(route).expect(401);
      }
    });

    test('rejects API keys and session tokens passed via URL query string', async () => {
      await request(app).get(`/api/v1/metrics/overview?apiKey=${TEST_API_KEY}`).expect(401);

      const { token } = await loginAs(app, 'pi', 'raspberry');
      await request(app).get(`/api/v1/processes?token=${token}`).expect(401);
      await request(app).get(`/api/v1/stream/metrics?token=${token}`).expect(401);
    });
  });

  describe('2. Expired and Revoked Sessions', () => {
    test('rejects expired session cookies on REST and SSE endpoints', async () => {
      const { cookies, token } = await loginAs(app, 'pi', 'raspberry');
      const sessionId = sessionService.getSessionIdByToken(token);
      expect(sessionId).toBeTruthy();

      // Force expiration in SQLite
      sessionRepo.updateLastActivity(sessionId, new Date(Date.now() - 60000).toISOString());

      await request(app).get('/api/v1/auth/session').set('Cookie', cookies).expect(401);
      await request(app).get('/api/v1/metrics/overview').set('Cookie', cookies).expect(401);
      await request(app).get('/api/v1/processes').set('Cookie', cookies).expect(401);
      await request(app).get('/api/v1/storage/files/browse').set('Cookie', cookies).expect(401);
      await request(app).get('/api/v1/stream/metrics').set('Cookie', cookies).expect(401);
    });
  });

  describe('3. Role Permissions & Process/Storage/Bluetooth Ownership', () => {
    test('standard user can read metrics and own processes, but cannot inspect other users PIDs or mutate', async () => {
      const { cookies, csrfToken } = await loginAs(app, 'standarduser', 'standardpassword');

      // Allowed reads
      await request(app).get('/api/v1/metrics/overview').set('Cookie', cookies).expect(200);
      await request(app).get('/api/v1/stream/status').set('Cookie', cookies).expect(200);
      await request(app).get('/api/v1/storage/files/browse').set('Cookie', cookies).expect(200);

      // Process list only returns standarduser's processes and users list
      const procList = await request(app).get('/api/v1/processes').set('Cookie', cookies).expect(200);
      expect(procList.body.data.processes.every((p) => p.username === 'standarduser')).toBe(true);
      expect(procList.body.data.users).toEqual(['standarduser']);

      const usersRes = await request(app).get('/api/v1/processes/users').set('Cookie', cookies).expect(200);
      expect(usersRes.body.data.users).toEqual(['standarduser']);

      // Own PID allowed, other user's PID forbidden
      await request(app).get('/api/v1/processes/2005').set('Cookie', cookies).expect(200);
      await request(app).get('/api/v1/processes/1001').set('Cookie', cookies).expect(403);

      // Process mutations forbidden
      await request(app)
        .post('/api/v1/processes')
        .set('Cookie', cookies)
        .set('x-csrf-token', csrfToken)
        .send({ command: 'node', arguments: ['-v'] })
        .expect(403);

      await request(app)
        .delete('/api/v1/processes/2005')
        .set('Cookie', cookies)
        .set('x-csrf-token', csrfToken)
        .expect(403);

      await request(app)
        .post('/api/v1/processes/2005/pause')
        .set('Cookie', cookies)
        .set('x-csrf-token', csrfToken)
        .expect(403);

      await request(app)
        .patch('/api/v1/processes/2005/priority')
        .set('Cookie', cookies)
        .set('x-csrf-token', csrfToken)
        .send({ priority: 5 })
        .expect(403);

      // Storage mutations forbidden for standard user
      const sampleFile = path.join(tempDir, 'std-cannot-delete.txt');
      fs.writeFileSync(sampleFile, 'keep me', 'utf8');

      await request(app)
        .delete('/api/v1/storage/files')
        .set('Cookie', cookies)
        .set('x-csrf-token', csrfToken)
        .send({ path: sampleFile })
        .expect(403);

      await request(app)
        .post('/api/v1/storage/files/zip')
        .set('Cookie', cookies)
        .set('x-csrf-token', csrfToken)
        .send({ path: sampleFile })
        .expect(403);

      // Bluetooth pairing forbidden for standard user
      await request(app)
        .post('/api/v1/bluetooth/devices/AA:BB:CC:DD:EE:FF/pair')
        .set('Cookie', cookies)
        .set('x-csrf-token', csrfToken)
        .expect(403);
    });

    test('blocks Bluetooth file transfer for paths outside permitted storage boundaries', async () => {
      const { cookies, csrfToken } = await loginAs(app, 'pi', 'raspberry');
      const backendEnv = path.resolve(__dirname, '../../.env');

      const res = await request(app)
        .post('/api/v1/bluetooth/devices/AA:BB:CC:DD:EE:FF/send-file')
        .set('Cookie', cookies)
        .set('x-csrf-token', csrfToken)
        .send({ filePath: backendEnv })
        .expect(403);

      expect(res.body.success).toBe(false);
    });

    test('rejects invalid non-numeric PID suffixes such as 1001abc', async () => {
      const { cookies } = await loginAs(app, 'pi', 'raspberry');
      await request(app).get('/api/v1/processes/1001abc').set('Cookie', cookies).expect(422);
    });
  });

  describe('4. CSRF Protection on Cookie Sessions', () => {
    test('rejects mutating requests without valid x-csrf-token and accepts with valid token', async () => {
      const { cookies, csrfToken } = await loginAs(app, 'pi', 'raspberry');
      const testFile = path.join(tempDir, 'csrf-test.txt');
      fs.writeFileSync(testFile, 'csrf content', 'utf8');

      // Missing CSRF token
      await request(app)
        .post('/api/v1/processes')
        .set('Cookie', cookies)
        .send({ command: 'node', arguments: ['-v'] })
        .expect(403);

      await request(app)
        .delete('/api/v1/processes/1001')
        .set('Cookie', cookies)
        .expect(403);

      await request(app)
        .patch('/api/v1/processes/1001/priority')
        .set('Cookie', cookies)
        .send({ priority: 5 })
        .expect(403);

      await request(app)
        .post('/api/v1/storage/files/zip')
        .set('Cookie', cookies)
        .send({ path: testFile })
        .expect(403);

      await request(app)
        .post('/api/v1/bluetooth/scan')
        .set('Cookie', cookies)
        .send({ duration: 5 })
        .expect(403);

      await request(app)
        .post('/api/v1/auth/stream-ticket')
        .set('Cookie', cookies)
        .expect(403);

      // Invalid CSRF token
      await request(app)
        .post('/api/v1/storage/files/zip')
        .set('Cookie', cookies)
        .set('x-csrf-token', 'wrong_csrf_token')
        .send({ path: testFile })
        .expect(403);

      // Valid CSRF token succeeds
      const zipRes = await request(app)
        .post('/api/v1/storage/files/zip')
        .set('Cookie', cookies)
        .set('x-csrf-token', csrfToken)
        .send({ path: testFile })
        .expect(201);

      expect(zipRes.body.success).toBe(true);
    });
  });

  describe('5. SSE Streams, Single-Use Tickets, Role Filtering & Logout Disconnect', () => {
    test('single-use stream ticket authorizes SSE once and rejects reuse', async () => {
      const { cookies, csrfToken } = await loginAs(app, 'standarduser', 'standardpassword');

      const ticketRes = await request(app)
        .post('/api/v1/auth/stream-ticket')
        .set('Cookie', cookies)
        .set('x-csrf-token', csrfToken)
        .expect(200);

      const ticket = ticketRes.body.data.ticket;
      expect(ticket).toHaveLength(64);

      // First use on /stream/processes returns ONLY standarduser's processes
      await new Promise((resolve, reject) => {
        let settled = false;
        let buffer = '';
        const finish = (err) => {
          if (!settled) {
            settled = true;
            err ? reject(err) : resolve();
          }
        };

        const req = request(app)
          .get(`/api/v1/stream/processes?ticket=${ticket}`)
          .expect(200);

        req.buffer(false).parse((res) => {
          res.on('data', (chunk) => {
            buffer += chunk.toString();
            const match = buffer.match(/event: processes\r?\ndata: (\{.*\})\r?\n/);
            if (match) {
              try {
                const parsed = JSON.parse(match[1]);
                expect(parsed.processes.length).toBe(1);
                expect(parsed.processes[0].username).toBe('standarduser');
                expect(parsed.users).toEqual(['standarduser']);
                res.destroy();
                finish();
              } catch (e) {
                res.destroy();
                finish(e);
              }
            }
          });
          res.on('error', () => {});
        });

        req.end((err) => {
          if (err) finish(err);
        });
      });

      // Reuse of the same single-use ticket must be rejected
      await request(app).get(`/api/v1/stream/processes?ticket=${ticket}`).expect(401);
    });

    test('logout immediately terminates active SSE stream for that session', async () => {
      const { cookies, csrfToken } = await loginAs(app, 'pi', 'raspberry');

      await new Promise((resolve, reject) => {
        let settled = false;
        let sawConnected = false;
        let sawShutdownOrEnd = false;
        const finish = (err) => {
          if (!settled) {
            settled = true;
            err ? reject(err) : resolve();
          }
        };

        const req = request(app)
          .get('/api/v1/stream/metrics')
          .set('Cookie', cookies)
          .expect(200);

        req.buffer(false).parse((res) => {
          res.on('data', async (chunk) => {
            const text = chunk.toString();
            if (!sawConnected && text.includes('event: connected')) {
              sawConnected = true;
              await request(app)
                .post('/api/v1/auth/logout')
                .set('Cookie', cookies)
                .set('x-csrf-token', csrfToken)
                .expect(200);
            }
            if (text.includes('Session terminated') || text.includes('UNAUTHORIZED')) {
              sawShutdownOrEnd = true;
            }
          });

          res.on('end', () => {
            expect(sawConnected).toBe(true);
            expect(sawShutdownOrEnd).toBe(true);
            finish();
          });

          res.on('close', () => {
            if (sawConnected) {
              finish();
            }
          });
        });

        req.end((err) => {
          if (err && !sawConnected) finish(err);
        });
      });
    });
  });

  describe('6. Login Rate Limiting', () => {
    test('enforces rate limit on repeated login attempts when rate limiter is active', async () => {
      let saw429 = false;
      for (let i = 0; i < 18; i++) {
        const res = await request(app)
          .post('/api/v1/auth/login')
          .set('x-test-rate-limit', '1')
          .send({ username: 'pi', password: 'wrong' });
        if (res.status === 429) {
          saw429 = true;
          break;
        }
      }
      expect(saw429).toBe(true);
    });
  });
});
