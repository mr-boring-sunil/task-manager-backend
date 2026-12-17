/**
 * End-to-End Bluetooth-to-Process Runs API Tests
 * Covers scheduler readiness, inbox/transfer validation, private staging,
 * lifecycle transitions (Completed/Failed/Stopped), Idle waiting, sched_ext detach,
 * restart reconciliation, cross-user isolation, Bluetooth artifact return, and deletion.
 */

process.env.SECURITY_DEV_MODE = 'false';
process.env.NODE_ENV = 'test';

const request = require('supertest');
const fs = require('fs');
const path = require('path');
const os = require('os');
const si = require('systeminformation');
const { mockProcesses } = require('../mocks/systeminformation.mock');

jest.mock('systeminformation');
const createApp = require('../../app');
const serverConfig = require('../../config/server.config');
const securityConfig = require('../../config/security.config');
const dse = require('../../engines/database-security-engine');
const se = require('../../engines/scheduling-engine');
const cee = require('../../engines/communication-execution-engine');
const tokenService = require('../../engines/database-security-engine/authentication/token.service');
const scxdClient = require('../../engines/scheduling-engine/adapters/scxd.client');
const bluetoothCollector = require('../../engines/scheduling-engine/collectors/bluetooth.collector');
const runManager = require('../../engines/scheduling-engine/managers/run.manager');

describe('Bluetooth-to-Process Runs REST API End-to-End', () => {
  let app;
  let tmpRoot;
  let inboxDir;
  let outsideDir;
  let runsBaseDir;
  let origInboxDir;
  let origBaseDir;
  let origPythonPath;
  let origAllowedWorkingDirs;

  let aliceToken;
  let bobToken;
  let standardToken;

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-runs-e2e-'));
    inboxDir = path.join(tmpRoot, 'bluetooth-inbox');
    outsideDir = path.join(tmpRoot, 'outside');
    runsBaseDir = path.join(tmpRoot, 'runs');
    fs.mkdirSync(inboxDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.mkdirSync(runsBaseDir, { recursive: true });

    origInboxDir = serverConfig.runs.inboxDir;
    origBaseDir = serverConfig.runs.baseDir;
    origPythonPath = serverConfig.runs.python3Path;
    origAllowedWorkingDirs = [...securityConfig.allowedWorkingDirs];

    serverConfig.runs.inboxDir = inboxDir;
    serverConfig.runs.baseDir = runsBaseDir;
    serverConfig.runs.python3Path = process.execPath;
    securityConfig.allowedWorkingDirs = [...origAllowedWorkingDirs, tmpRoot];

    await dse.init(':memory:');
    await se.init(dse.interface);
    await cee.init(se.interface, dse.interface);
    app = createApp();

    aliceToken = tokenService.generateToken({ id: 'u-alice', username: 'alice', role: 'admin' });
    bobToken = tokenService.generateToken({ id: 'u-bob', username: 'bob', role: 'admin' });
    standardToken = tokenService.generateToken({ id: 'u-std', username: 'charlie', role: 'standard' });
  });

  afterAll(() => {
    runManager.stopPollingLoop();
    scxdClient.setMockTransport(null);
    serverConfig.runs.inboxDir = origInboxDir;
    serverConfig.runs.baseDir = origBaseDir;
    serverConfig.runs.python3Path = origPythonPath;
    securityConfig.allowedWorkingDirs = origAllowedWorkingDirs;
    dse.close();
    cee.streamService.closeAll();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch (_) {}
  });

  afterEach(() => {
    scxdClient.setMockTransport(null);
    serverConfig.runs.python3Path = process.execPath;
    jest.restoreAllMocks();
  });

  test('preserves existing GET /api/v1/processes endpoint', async () => {
    si.processes.mockResolvedValue(mockProcesses);
    const res = await request(app)
      .get('/api/v1/processes?limit=5')
      .set('Authorization', `Bearer ${aliceToken}`)
      .expect(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data.processes)).toBe(true);
  });

  test.each(['rejects', 'returns null'])('scheduler readiness degrades when the probe %s', async (failure) => {
    scxdClient.setMockTransport({
      getReadiness: async () => {
        if (failure === 'rejects') throw new Error('Probe failed');
        return null;
      },
    });
    const res = await request(app)
      .get('/api/v1/runs/scheduler-status')
      .set('Authorization', `Bearer ${aliceToken}`)
      .expect(200);
    expect(res.body.data.policies).toHaveLength(5);
    expect(res.body.data.policies.filter((p) => p.available).map((p) => p.id)).toEqual(['linux-default']);
    expect(res.body.data.reason).toBe('Scheduler readiness could not be verified.');
  });

  test('scheduler readiness reports Linux Default available and custom policies unavailable with reason', async () => {
    const res = await request(app)
      .get('/api/v1/runs/scheduler-status')
      .set('Authorization', `Bearer ${aliceToken}`)
      .expect(200);

    expect(res.body.data.defaultPolicy).toBe('linux-default');
    const policies = res.body.data.policies;
    const def = policies.find((p) => p.id === 'linux-default');
    const fifo = policies.find((p) => p.id === 'fifo');
    expect(def.available).toBe(true);
    expect(def.origin).toBe('kernel');
    expect(fifo.origin).toBe('project-built');
    if (!res.body.data.schedExtAvailable) {
      expect(fifo.available).toBe(false);
      expect(typeof fifo.unavailableReason).toBe('string');
      expect(fifo.unavailableReason.length).toBeGreaterThan(0);
    }
  });

  test('enforces auth, process.create RBAC, inbox containment, transfer completion, and extension rules', async () => {
    const okScript = path.join(inboxDir, 'ok.py');
    const badExt = path.join(inboxDir, 'notes.txt');
    const outsideScript = path.join(outsideDir, 'evil.py');
    fs.writeFileSync(okScript, 'process.exit(0);', 'utf8');
    fs.writeFileSync(badExt, 'hello', 'utf8');
    fs.writeFileSync(outsideScript, 'process.exit(0);', 'utf8');

    // Unauthenticated -> 401
    await request(app).post('/api/v1/runs').send({ filePath: okScript }).expect(401);

    // Standard user lacking process.create -> 403
    await request(app)
      .post('/api/v1/runs')
      .set('Authorization', `Bearer ${standardToken}`)
      .send({ filePath: okScript })
      .expect(403);

    // Path outside configured inbox -> 403
    await request(app)
      .post('/api/v1/runs')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ filePath: outsideScript, policy: 'linux-default' })
      .expect(403);

    // Unsupported extension -> 422
    await request(app)
      .post('/api/v1/runs')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ filePath: badExt, policy: 'linux-default' })
      .expect(422);

    // Incomplete transfer -> 409
    dse.upsertBluetoothTransfer({
      id: 'tx-pending-1',
      name: 'ok.py',
      filePath: okScript,
      size: 16,
      status: 'pending',
    });
    await request(app)
      .post('/api/v1/runs')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ filePath: okScript, policy: 'linux-default', transferId: 'tx-pending-1' })
      .expect(409);

    // Custom policy when sched_ext unavailable -> 503
    scxdClient.setMockTransport({
      getReadiness: async () => ({
        schedExtAvailable: false,
        schedExtAttached: false,
        tracepointsAvailable: false,
        btfAvailable: false,
        cgroupV2Available: true,
        kernelVersion: '6.6.51-rpi',
        arch: 'arm64',
        reason: 'Kernel 6.6.51-rpi does not support sched_ext (Linux 6.12+ required)',
      }),
    });
    await request(app)
      .post('/api/v1/runs')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ filePath: okScript, policy: 'fifo' })
      .expect(503);
  });

  test('executes completed transfer script under Linux Default, creates artifacts, sends via BT, and allows post-transfer deletion while preserving run summary', async () => {
    const scriptPath = path.join(inboxDir, 'monitor.py');
    fs.writeFileSync(
      scriptPath,
      `
      const fs = require('fs');
      const path = require('path');
      const outDir = process.env.TASK_MANAGER_OUTPUT_DIR;
      fs.writeFileSync(path.join(outDir, 'monitor.log'), 'arg=' + process.argv.slice(2).join(','), 'utf8');
      fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify({ ok: true }), 'utf8');
      process.exit(0);
      `,
      'utf8'
    );

    dse.upsertBluetoothTransfer({
      id: 'tx-done-1',
      name: 'monitor.py',
      filePath: scriptPath,
      size: 200,
      deviceMac: 'AA:BB:CC:DD:EE:FF',
      deviceName: 'Pixel Phone',
      status: 'completed',
      completedAt: new Date().toISOString(),
    });

    const createRes = await request(app)
      .post('/api/v1/runs')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({
        filePath: scriptPath,
        arguments: ['--fast', 'eth0'],
        policy: 'linux-default',
        transferId: 'tx-done-1',
      })
      .expect(201);

    const runId = createRes.body.data.id;
    expect(createRes.body.data.policy).toBe('linux-default');
    expect(createRes.body.data.policyOrigin).toBe('kernel');

    // Wait for child process to finish cleanly
    let completedRun = createRes.body.data;
    for (let i = 0; i < 30 && !['Completed', 'Failed', 'Stopped'].includes(completedRun.state); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      const pollRes = await request(app)
        .get(`/api/v1/runs/${runId}`)
        .set('Authorization', `Bearer ${aliceToken}`)
        .expect(200);
      completedRun = pollRes.body.data;
    }
    expect(completedRun.state).toBe('Completed');
    expect(completedRun.exitCode).toBe(0);

    // Cross-user access must be rejected with 403
    await request(app)
      .get(`/api/v1/runs/${runId}`)
      .set('Authorization', `Bearer ${bobToken}`)
      .expect(403);
    await request(app)
      .post(`/api/v1/runs/${runId}/stop`)
      .set('Authorization', `Bearer ${bobToken}`)
      .expect(403);
    await request(app)
      .get(`/api/v1/runs/${runId}/artifacts`)
      .set('Authorization', `Bearer ${bobToken}`)
      .expect(403);

    // Bob's list must not include Alice's run
    const bobList = await request(app)
      .get('/api/v1/runs')
      .set('Authorization', `Bearer ${bobToken}`)
      .expect(200);
    expect(bobList.body.data.runs.find((r) => r.id === runId)).toBeUndefined();

    // Alice lists artifacts and confirms neither is deletable before BT send
    const artRes = await request(app)
      .get(`/api/v1/runs/${runId}/artifacts`)
      .set('Authorization', `Bearer ${aliceToken}`)
      .expect(200);
    expect(artRes.body.data.artifacts).toHaveLength(2);
    expect(artRes.body.data.artifacts.every((a) => a.deletable === false)).toBe(true);

    // Deleting before BT send must be rejected (409)
    await request(app)
      .delete(`/api/v1/runs/${runId}/artifacts/monitor.log`)
      .set('Authorization', `Bearer ${aliceToken}`)
      .expect(409);

    // Send artifact via Bluetooth (mock collector sendFile)
    jest.spyOn(bluetoothCollector, 'sendFile').mockResolvedValue({
      success: true,
      mac: 'AA:BB:CC:DD:EE:FF',
      fileName: 'monitor.log',
      bytesTransferred: 15,
    });
    jest.spyOn(bluetoothCollector, 'getDeviceInfo').mockResolvedValue({
      mac: 'AA:BB:CC:DD:EE:FF',
      name: 'Pixel Phone',
    });

    const sendRes = await request(app)
      .post(`/api/v1/runs/${runId}/artifacts/monitor.log/send`)
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ mac: 'AA:BB:CC:DD:EE:FF' })
      .expect(200);

    expect(sendRes.body.data.success).toBe(true);
    expect(sendRes.body.data.artifact.btSent).toBe(true);
    expect(sendRes.body.data.artifact.deletable).toBe(true);

    // Explicit delete succeeds after confirmed transfer
    await request(app)
      .delete(`/api/v1/runs/${runId}/artifacts/monitor.log`)
      .set('Authorization', `Bearer ${aliceToken}`)
      .expect(200);

    // Run history and summary remain preserved after deletion
    const detailAfterDelete = await request(app)
      .get(`/api/v1/runs/${runId}`)
      .set('Authorization', `Bearer ${aliceToken}`)
      .expect(200);
    expect(detailAfterDelete.body.data.state).toBe('Completed');
    expect(detailAfterDelete.body.data.summary.policy).toBe('linux-default');
    expect(detailAfterDelete.body.data.artifacts.map((a) => a.filename)).toEqual(['result.json']);
  });

  test('handles nonzero exits, interpreter launch errors, and stop requests cleanly', async () => {
    const failScript = path.join(inboxDir, 'fail.py');
    const longScript = path.join(inboxDir, 'long.py');
    fs.writeFileSync(failScript, 'process.exit(3);', 'utf8');
    fs.writeFileSync(longScript, 'setInterval(() => {}, 1000);', 'utf8');

    // Nonzero exit -> Failed
    const failRes = await request(app)
      .post('/api/v1/runs')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ filePath: failScript, policy: 'linux-default' })
      .expect(201);
    let failRun = failRes.body.data;
    for (let i = 0; i < 30 && failRun.state !== 'Failed'; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      const pollRes = await request(app)
        .get(`/api/v1/runs/${failRun.id}`)
        .set('Authorization', `Bearer ${aliceToken}`)
        .expect(200);
      failRun = pollRes.body.data;
    }
    expect(failRun.state).toBe('Failed');
    expect(failRun.exitCode).toBe(3);

    // Interpreter launch error -> 500, persisted Failed, never Running
    serverConfig.runs.python3Path = '/nonexistent/missing-python3-bin';
    const launchErrRes = await request(app)
      .post('/api/v1/runs')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ filePath: failScript, policy: 'linux-default' })
      .expect(500);
    expect(launchErrRes.body.success).toBe(false);
    expect(launchErrRes.body.message).toMatch(/launch failed/i);
    expect(launchErrRes.body.error.details.run.state).toBe('Failed');
    expect(launchErrRes.body.error.details.run.startedAt).toBeNull();

    // Stop -> Stopped after exit
    serverConfig.runs.python3Path = process.execPath;
    const longRes = await request(app)
      .post('/api/v1/runs')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ filePath: longScript, policy: 'linux-default' })
      .expect(201);
    expect(longRes.body.data.state).toBe('Running');

    const stopRes = await request(app)
      .post(`/api/v1/runs/${longRes.body.data.id}/stop`)
      .set('Authorization', `Bearer ${aliceToken}`)
      .expect(200);
    expect(stopRes.body.data.state).toBe('Stopped');
  });

  test('handles custom policy Idle waiting, sched_ext detach failure with output retention, and restart reconciliation', async () => {
    const scriptPath = path.join(inboxDir, 'custom.py');
    fs.writeFileSync(scriptPath, 'console.log("hi");', 'utf8');

    let detached = false;
    scxdClient.setMockTransport({
      getReadiness: async () => ({
        schedExtAvailable: !detached,
        schedExtAttached: !detached,
        tracepointsAvailable: true,
        btfAvailable: true,
        cgroupV2Available: true,
        kernelVersion: '6.12.10-rpi',
        arch: 'arm64',
        reason: detached ? 'sched_ext detached' : null,
      }),
      startRun: async ({ runId, outputDir }) => {
        fs.writeFileSync(path.join(outputDir, 'partial.log'), 'before-detach', 'utf8');
        return {
          supervisedBy: 'scxd',
          pid: runId.includes('idle') ? 41001 : 41002,
          cgroupPath: `/sys/fs/cgroup/taskmgr.slice/run-${runId}`,
        };
      },
      getRunState: async () => ({
        ok: true,
        active: !detached,
        exited: detached,
        pid: 41001,
        stopRequested: false,
        schedulerLost: detached,
        exitCode: detached ? -1 : 0,
        exitSignal: detached ? 9 : 0,
        failureReason: detached ? 'sched_ext scheduler detached mid-run' : '',
        stats: {
          cpuTimeNs: 4500000,
          waitTimeNs: 12000000,
          dispatches: detached ? 1 : 0,
          migrations: 1,
          wakeups: 2,
          droppedEvents: 1,
          lastEstBurstNs: 10000000,
          activeQueued: detached ? 0 : 1,
        },
        events: [
          { tsNs: 1000, pid: 41001, cpu: 2, prevCpu: 1, policyId: 4, type: 7, v1: 0, v2: 0 },
        ],
      }),
      isRunAlive: async () => false,
    });

    const idleRunRes = await request(app)
      .post('/api/v1/runs')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ filePath: scriptPath, policy: 'idle' })
      .expect(201);

    expect(idleRunRes.body.data.policy).toBe('idle');
    expect(idleRunRes.body.data.policyOrigin).toBe('project-built');
    expect(idleRunRes.body.data.activityStatus).toBe('Waiting for idle CPU');

    // Simulate sched_ext detach mid-run
    detached = true;
    const afterDetach = await request(app)
      .get(`/api/v1/runs/${idleRunRes.body.data.id}`)
      .set('Authorization', `Bearer ${aliceToken}`)
      .expect(200);

    expect(afterDetach.body.data.state).toBe('Failed');
    expect(afterDetach.body.data.failureReason).toMatch(/detached/i);
    expect(afterDetach.body.data.summary.droppedEvents).toBe(1);
    expect(afterDetach.body.data.artifacts.map((a) => a.filename)).toContain('partial.log');

    // Restart reconciliation test: seed an active DB record whose supervisor process is dead
    dse.createRun({
      id: 'run_restart_orphan',
      ownerId: 'u-alice',
      ownerUsername: 'alice',
      sourceFilename: 'custom.py',
      sourcePath: scriptPath,
      stagedPath: scriptPath,
      outputDir: path.join(runsBaseDir, 'run_restart_orphan', 'output'),
      interpreter: process.execPath,
      arguments: [],
      policy: 'linux-default',
      policyOrigin: 'kernel',
      pid: 999999,
      state: 'Running',
      createdAt: new Date().toISOString(),
    });

    const reconciled = await se.reconcileActiveRuns();
    expect(reconciled.find((r) => r.id === 'run_restart_orphan')).toEqual({
      id: 'run_restart_orphan',
      state: 'Failed',
      action: 'marked_failed',
    });
  });

  test('covers failed cgroup placement, failed scheduler assignment, production supervisor unavailability, and immediate exits', async () => {
    const scriptPath = path.join(inboxDir, 'launch_checks.py');
    fs.writeFileSync(scriptPath, 'process.exit(0);', 'utf8');

    // 1. Failed cgroup placement -> 500, persisted Failed, never Running
    scxdClient.setMockTransport({
      getReadiness: async () => ({
        schedExtAvailable: true,
        schedExtAttached: true,
        tracepointsAvailable: true,
        btfAvailable: true,
        cgroupV2Available: true,
        kernelVersion: '6.12.10-rpi',
        arch: 'arm64',
        reason: null,
      }),
      startRun: async () => {
        const err = new Error('Failed to place workload PID into run cgroup');
        err.code = 'PROCESS_SPAWN_FAILED';
        err.statusCode = 500;
        throw err;
      },
    });

    const cgFail = await request(app)
      .post('/api/v1/runs')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ filePath: scriptPath, policy: 'rr' })
      .expect(500);
    expect(cgFail.body.message).toMatch(/cgroup/i);
    expect(cgFail.body.error.details.run.state).toBe('Failed');
    expect(cgFail.body.error.details.run.startedAt).toBeNull();

    // 2. Failed scheduler assignment -> 500, persisted Failed, never Running
    scxdClient.setMockTransport({
      getReadiness: async () => ({
        schedExtAvailable: true,
        schedExtAttached: true,
        tracepointsAvailable: true,
        btfAvailable: true,
        cgroupV2Available: true,
        kernelVersion: '6.12.10-rpi',
        arch: 'arm64',
        reason: null,
      }),
      startRun: async () => {
        const err = new Error('Failed to assign SCHED_EXT policy: Operation not permitted');
        err.code = 'PROCESS_SPAWN_FAILED';
        err.statusCode = 500;
        throw err;
      },
    });

    const schedFail = await request(app)
      .post('/api/v1/runs')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ filePath: scriptPath, policy: 'fifo' })
      .expect(500);
    expect(schedFail.body.message).toMatch(/SCHED_EXT/i);
    expect(schedFail.body.error.details.run.state).toBe('Failed');
    expect(schedFail.body.error.details.run.startedAt).toBeNull();

    // 3. Immediate exit preserved accurately without polling delay
    scxdClient.setMockTransport({
      getReadiness: async () => ({
        schedExtAvailable: true,
        schedExtAttached: true,
        tracepointsAvailable: true,
        btfAvailable: true,
        cgroupV2Available: true,
        kernelVersion: '6.12.10-rpi',
        arch: 'arm64',
        reason: null,
      }),
      startRun: async ({ runId }) => ({
        supervisedBy: 'scxd',
        pid: 42001,
        cgroupPath: `/sys/fs/cgroup/taskmgr.slice/run-${runId}`,
        exited: true,
        exitCode: 0,
        exitSignal: null,
      }),
      getRunState: async () => ({
        ok: true,
        active: false,
        exited: true,
        pid: 42001,
        exitCode: 0,
        exitSignal: 0,
        stats: { cpuTimeNs: 100000, waitTimeNs: 0, dispatches: 1, migrations: 0, wakeups: 1, droppedEvents: 0 },
        events: [],
      }),
    });

    const immOk = await request(app)
      .post('/api/v1/runs')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ filePath: scriptPath, policy: 'rr' })
      .expect(201);
    expect(immOk.body.data.state).toBe('Completed');
    expect(immOk.body.data.exitCode).toBe(0);

    // 4. Production supervisor unavailability (cannot fall back to local launcher)
    scxdClient.setMockTransport(null);
    const prevNodeEnv = process.env.NODE_ENV;
    const prevAllowLocal = serverConfig.runs.allowLocalRunLauncher;
    process.env.NODE_ENV = 'production';
    serverConfig.runs.allowLocalRunLauncher = false;
    try {
      const prodSupFail = await request(app)
        .post('/api/v1/runs')
        .set('Authorization', `Bearer ${aliceToken}`)
        .send({ filePath: scriptPath, policy: 'linux-default' })
        .expect(503);
      expect(prodSupFail.body.message).toMatch(/supervisor/i);
      expect(prodSupFail.body.error.details.run.state).toBe('Failed');
      expect(prodSupFail.body.error.details.run.startedAt).toBeNull();
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      serverConfig.runs.allowLocalRunLauncher = prevAllowLocal;
    }
  });

  test('supports server-registered executables in POST /api/v1/runs, transferId-only script launch, and Linux Default without sched_ext', async () => {
    // Scheduler readiness exposes registered executables
    const statusRes = await request(app)
      .get('/api/v1/runs/scheduler-status')
      .set('Authorization', `Bearer ${aliceToken}`)
      .expect(200);
    expect(Array.isArray(statusRes.body.data.executables)).toBe(true);
    expect(statusRes.body.data.executables.some((e) => e.id === 'node')).toBe(true);

    // Reject unregistered executable ID and ambiguous payloads
    await request(app)
      .post('/api/v1/runs')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ executableId: 'nmap', policy: 'linux-default' })
      .expect(403);

    await request(app)
      .post('/api/v1/runs')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ executableId: 'node', filePath: path.join(inboxDir, 'x.py'), policy: 'linux-default' })
      .expect(422);

    // Launch server-registered executable ('node') under Linux Default when sched_ext is unavailable
    const execRunRes = await request(app)
      .post('/api/v1/runs')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({
        executableId: 'node',
        arguments: ['-e', 'console.log(process.env.DEMO_VAR)'],
        workingDirectory: tmpRoot,
        env: { DEMO_VAR: 'hello-exec' },
        policy: 'linux-default',
      })
      .expect(201);
    expect(execRunRes.body.data.targetType).toBe('executable');
    expect(execRunRes.body.data.executableId).toBe('node');
    expect(execRunRes.body.data.policy).toBe('linux-default');

    // Launch registered executable with Round Robin via supervised sched_ext
    scxdClient.setMockTransport({
      getReadiness: async () => ({
        schedExtAvailable: true,
        schedExtAttached: true,
        tracepointsAvailable: true,
        btfAvailable: true,
        cgroupV2Available: true,
        kernelVersion: '6.12.10-rpi',
        arch: 'arm64',
        reason: null,
      }),
      startRun: async ({ runId, scriptPath }) => {
        expect(scriptPath).toBeNull();
        return {
          supervisedBy: 'scxd',
          pid: 43001,
          cgroupPath: `/sys/fs/cgroup/taskmgr.slice/run-${runId}`,
          exited: true,
          exitCode: 0,
          exitSignal: null,
        };
      },
      getRunState: async () => ({
        ok: true,
        active: false,
        exited: true,
        pid: 43001,
        exitCode: 0,
        exitSignal: 0,
        stats: { cpuTimeNs: 500000, waitTimeNs: 0, dispatches: 1, migrations: 0, wakeups: 1, droppedEvents: 0 },
        events: [],
      }),
    });

    const rrExecRes = await request(app)
      .post('/api/v1/runs')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ executableId: 'node', arguments: ['-v'], policy: 'rr' })
      .expect(201);
    expect(rrExecRes.body.data.targetType).toBe('executable');
    expect(rrExecRes.body.data.policy).toBe('rr');
    expect(rrExecRes.body.data.policyOrigin).toBe('project-built');
    expect(rrExecRes.body.data.state).toBe('Completed');

    // Launch script by transferId alone (resolved server-side)
    const tidScript = path.join(inboxDir, 'by_transfer.py');
    fs.writeFileSync(tidScript, 'process.exit(0);', 'utf8');
    dse.upsertBluetoothTransfer({
      id: 'tx-only-1',
      name: 'by_transfer.py',
      filePath: tidScript,
      size: 16,
      status: 'completed',
      completedAt: new Date().toISOString(),
    });
    scxdClient.setMockTransport(null);

    const tidRunRes = await request(app)
      .post('/api/v1/runs')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ transferId: 'tx-only-1', policy: 'linux-default' })
      .expect(201);
    expect(tidRunRes.body.data.targetType).toBe('script');
    expect(tidRunRes.body.data.transferId).toBe('tx-only-1');
    expect(tidRunRes.body.data.sourceFilename).toBe('by_transfer.py');
  });

  test('returns structured 503 errors instead of opaque 500 on workspace permission failure or unavailable supervisor/bluetooth', async () => {
    const mkdirSpy = jest.spyOn(fs, 'mkdirSync').mockImplementationOnce(() => {
      const e = new Error('EACCES: permission denied, mkdir');
      e.code = 'EACCES';
      throw e;
    });

    const permFailRes = await request(app)
      .post('/api/v1/runs')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ executableId: 'node', policy: 'linux-default' })
      .expect(503);
    expect(permFailRes.body.message).toMatch(/Run workspace directory/i);
    mkdirSpy.mockRestore();

    // Bluetooth CLI unavailable on non-Linux returns 503 with clear reason rather than 500 internal error
    if (process.platform !== 'linux') {
      const btStatusRes = await request(app)
        .get('/api/v1/bluetooth/status')
        .set('Authorization', `Bearer ${aliceToken}`)
        .expect(503);
      expect(btStatusRes.body.error.code).toBe('BT_NOT_AVAILABLE');
      expect(btStatusRes.body.message).toMatch(/Bluetooth adapter not available/i);
    }
  });
  test('paginates owner history with tied timestamps and finds older active runs', async () => {
    const create = (id, ownerUsername, state, createdAt) => dse.createRun({
      id, ownerUsername, state, createdAt,
      sourceFilename: 'history.py', sourcePath: inboxDir, stagedPath: inboxDir,
      outputDir: runsBaseDir, interpreter: process.execPath, arguments: [],
      policy: 'linux-default', policyOrigin: 'kernel',
    });
    const createdAt = new Date().toISOString();
    const ids = Array.from({ length: 105 }, (_, index) => `run_history_${String(index).padStart(3, '0')}`);
    ids.forEach(id => create(id, 'alice', 'Completed', createdAt));
    create('run_history_bob', 'bob', 'Completed', createdAt);
    create('run_history_old_active', 'alice', 'Running', '2000-01-01T00:00:00.000Z');

    const seen = [];
    let cursor;
    do {
      const response = await request(app).get('/api/v1/runs/history')
        .query({ state: 'Completed', ...(cursor ? { cursor } : {}) })
        .set('Authorization', `Bearer ${aliceToken}`).expect(200);
      expect(response.body.data.runs.length).toBeLessThanOrEqual(25);
      expect(response.body.data.runs.every(run => run.state === 'Completed')).toBe(true);
      seen.push(...response.body.data.runs.map(run => run.id));
      cursor = response.body.data.nextCursor;
    } while (cursor);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.filter(id => ids.includes(id))).toEqual([...ids].reverse());
    expect(seen).not.toContain('run_history_bob');

    const active = await request(app).get('/api/v1/runs?active=true')
      .set('Authorization', `Bearer ${aliceToken}`).expect(200);
    expect(active.body.data.runs.map(run => run.id)).toContain('run_history_old_active');
    await request(app).get('/api/v1/runs/history?cursor=invalid')
      .set('Authorization', `Bearer ${aliceToken}`).expect(422);
  });

});
