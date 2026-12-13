/**
 * End-to-End Metrics & Stream API Tests
 * Raspberry Pi Task Manager — Unified Backend
 */

process.env.SECURITY_DEV_MODE = 'false';
process.env.NODE_ENV = 'test';

const request = require('supertest');
const createApp = require('../../app');
const dse = require('../../engines/database-security-engine');
const se = require('../../engines/scheduling-engine');
const cee = require('../../engines/communication-execution-engine');
const si = require('systeminformation');
const {
  mockCurrentLoad,
  mockMem,
  mockFsSize,
  mockCpu,
  mockNetworkStats,
  mockNetworkInterfaces,
  mockCpuTemperatureAvailable,
  mockCpuTemperatureUnavailable,
} = require('../mocks/systeminformation.mock');

jest.mock('systeminformation');

const TEST_API_KEY = 'dev-task-manager-key-change-in-production';

describe('Metrics & SSE Stream End-to-End', () => {
  let app;

  beforeAll(async () => {
    await dse.init(':memory:');
    await se.init();
    await cee.init(se.interface, dse.interface);
    app = createApp();
  });

  afterAll(() => {
    dse.close();
    cee.streamService.closeAll();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    si.currentLoad.mockResolvedValue(mockCurrentLoad);
    si.mem.mockResolvedValue(mockMem);
    si.fsSize.mockResolvedValue(mockFsSize);
    si.cpu.mockResolvedValue(mockCpu);
    si.networkStats.mockResolvedValue(mockNetworkStats);
    si.networkInterfaces.mockResolvedValue(mockNetworkInterfaces);
    si.cpuTemperature.mockResolvedValue(mockCpuTemperatureAvailable);
  });

  test('rejects anonymous requests to metrics and stream endpoints with 401', async () => {
    await request(app).get('/api/v1/metrics/overview').expect(401);
    await request(app).get('/api/v1/metrics/history').expect(401);
    await request(app).get('/api/v1/metrics/cpu').expect(401);
    await request(app).get('/api/v1/stream/status').expect(401);
    await request(app).get('/api/v1/stream/metrics').expect(401);
    await request(app).get('/api/v1/stream/processes').expect(401);
  });

  test('GET /api/v1/metrics/overview returns system overview', async () => {
    const res = await request(app)
      .get('/api/v1/metrics/overview')
      .set('x-api-key', TEST_API_KEY)
      .expect(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toHaveProperty('cpuUtilization');
    expect(res.body.data).toHaveProperty('totalRam');
    expect(res.body.data).toHaveProperty('cpuTemperature', 48.5);
    expect(res.body.data).toHaveProperty('networkRxBytesPerSec', 2048);
    expect(res.body.data).toHaveProperty('networkTxBytesPerSec', 512);
  });

  test('GET /api/v1/metrics/history returns buffered telemetry samples', async () => {
    await request(app)
      .get('/api/v1/metrics/overview')
      .set('x-api-key', TEST_API_KEY)
      .expect(200);

    const res = await request(app)
      .get('/api/v1/metrics/history?window=60')
      .set('x-api-key', TEST_API_KEY)
      .expect(200);

    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data.samples)).toBe(true);
    expect(res.body.data.samples.length).toBeGreaterThanOrEqual(1);
    expect(res.body.data.samples[0]).toHaveProperty('cpu');
    expect(res.body.data.samples[0]).toHaveProperty('memory');
  });

  test('GET /api/v1/metrics/cpu returns CPU core details', async () => {
    const res = await request(app)
      .get('/api/v1/metrics/cpu')
      .set('x-api-key', TEST_API_KEY)
      .expect(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toHaveProperty('perCoreUtilization');
  });

  test('GET /api/v1/metrics/temperature reports unavailable when sensor is missing', async () => {
    si.cpuTemperature.mockResolvedValue(mockCpuTemperatureUnavailable);
    const res = await request(app)
      .get('/api/v1/metrics/temperature')
      .set('x-api-key', TEST_API_KEY)
      .expect(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.celsius).toBeNull();
    expect(res.body.data.status).toBe('unavailable');
  });

  test('GET /api/v1/stream/metrics establishes SSE stream with valid headers', (done) => {
    let completed = false;
    const safeDone = (err) => {
      if (!completed) {
        completed = true;
        done(err);
      }
    };

    const req = request(app)
      .get('/api/v1/stream/metrics')
      .set('x-api-key', TEST_API_KEY)
      .expect('Content-Type', /text\/event-stream/)
      .expect('Cache-Control', /no-cache/)
      .expect('Connection', /keep-alive/)
      .expect(200);

    req.buffer(false).parse((res) => {
      res.on('data', (chunk) => {
        const text = chunk.toString();
        if (text.includes('event: connected') || text.includes('event: metrics')) {
          res.destroy();
          safeDone();
        }
      });
      res.on('error', () => {});
    });

    req.end((err) => {
      if (err) safeDone(err);
    });
  });

  test('GET /api/v1/stream/status reports active subscribers', async () => {
    const res = await request(app)
      .get('/api/v1/stream/status')
      .set('x-api-key', TEST_API_KEY)
      .expect(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toHaveProperty('metricsClientsCount');
    expect(res.body.data).toHaveProperty('processesClientsCount');
  });
});
