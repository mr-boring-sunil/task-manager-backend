/**
 * Run Manager (SE)
 * Manages validated Bluetooth-to-Process script runs, private staging & output dirs,
 * cgroup / sched_ext supervision via taskmgr-scxd, bounded scheduling telemetry,
 * restart reconciliation, and run output artifacts.
 * Raspberry Pi Task Manager — Scheduling Engine
 */

const fs = require('fs');
const accountFiles = require('./account-files');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const serverConfig = require('../../../config/server.config');
const securityConfig = require('../../../config/security.config');
const processValidator = require('../validation/process.validator');
const scxdClient = require('../adapters/scxd.client');
const bluetoothManager = require('./bluetooth.manager');
const { seLogger } = require('../../../shared/logger/engineLogger');
const {
  AppError,
  ValidationError,
  ForbiddenError,
  NotFoundError,
  ConflictError,
  ServiceUnavailableError,
} = require('../../../shared/errors/AppError');
const { ERROR_CODES } = require('../../../shared/errors/errorCodes');

const RUN_POLICIES = [
  {
    id: 'linux-default',
    numericId: 0,
    label: 'Linux Default',
    origin: 'kernel',
    originLabel: 'Kernel Scheduler (SCHED_OTHER)',
    description: 'Scheduled by the running Linux kernel fair scheduler alongside ordinary processes.',
  },
  {
    id: 'fifo',
    numericId: 1,
    label: 'FIFO',
    origin: 'project-built',
    originLabel: 'Project-built Policy (sched_ext)',
    description: 'Arrival-order FIFO queue; 20 ms cross-policy reevaluation preserving runnable place.',
  },
  {
    id: 'sjf',
    numericId: 2,
    label: 'SJF',
    origin: 'project-built',
    originLabel: 'Project-built Policy (sched_ext)',
    description: 'Shortest estimated CPU burst (10 ms initial, 50/50 EWMA, 20 ms slice, 250 ms aging).',
  },
  {
    id: 'rr',
    numericId: 3,
    label: 'Round Robin',
    origin: 'project-built',
    originLabel: 'Project-built Policy (sched_ext)',
    description: '5 ms time slices; runnable tasks return to the Round Robin tail.',
  },
  {
    id: 'idle',
    numericId: 4,
    label: 'Idle',
    origin: 'project-built',
    originLabel: 'Project-built Policy (sched_ext)',
    description: 'Dispatches only when an eligible CPU would otherwise be idle (1 ms slice).',
  },
];

const POLICY_MAP = new Map(RUN_POLICIES.map((p) => [p.id, p]));
const TERMINAL_STATES = new Set(['Completed', 'Failed', 'Stopped']);
const MAX_TIMELINE_EVENTS = 200;

const EVENT_TYPE_NAMES = {
  1: 'wakeup',
  2: 'dispatch',
  3: 'slice_expired',
  4: 'migration',
  5: 'sjf_estimate_update',
  6: 'aging_boost',
  7: 'idle_dispatch',
  8: 'idle_yield',
  9: 'sched_lost',
};

function isWithinDir(targetPath, baseDir) {
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const t = norm(targetPath);
  const b = norm(baseDir);
  if (t === b) return true;
  const sep = b.endsWith(path.sep) ? b : b + path.sep;
  return t.startsWith(sep);
}

function formatNsMs(ns) {
  if (!ns || Number.isNaN(Number(ns))) return '0.00';
  return (Number(ns) / 1e6).toFixed(2);
}

class RunManager {
  constructor() {
    this._runStore = null;
    this._transferStore = null;
    this._listeners = new Set();
    this._timelines = new Map(); // runId -> { events: [], seenKeys: Set, lastDispatchCount, lastDispatchAt }
    this._pollTimer = null;
    this._polling = false;
    this._publishing = new Map();
  }

  setStores({ runStore, transferStore }) {
    if (runStore) this._runStore = runStore;
    if (transferStore) this._transferStore = transferStore;
  }

  onRunEvent(listener) {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _emit(eventType, run) {
    for (const fn of this._listeners) {
      try {
        fn(eventType, run);
      } catch (err) {
        seLogger.warn(`[RunManager] Listener error: ${err.message}`);
      }
    }
  }

  _requireStore() {
    if (!this._runStore) {
      throw new AppError('Run store is not initialized', 500, ERROR_CODES.INTERNAL_ERROR);
    }
    return this._runStore;
  }

  _resolveExecutablePath(execId) {
    const envKey = `RUN_EXEC_${execId.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}_PATH`;
    if (process.env[envKey]) {
      return process.env[envKey];
    }
    if (execId === 'python3') return serverConfig.runs.python3Path;
    if (execId === 'sh' || execId === 'bash') {
      if (execId === 'bash' && process.platform === 'linux' && fs.existsSync('/bin/bash')) {
        return '/bin/bash';
      }
      if (execId === 'sh' && process.platform === 'linux' && fs.existsSync('/bin/sh')) {
        return '/bin/sh';
      }
      return serverConfig.runs.shPath;
    }
    if (execId === 'node') return serverConfig.runs.nodePath || process.execPath;

    if (process.platform === 'linux') {
      for (const dir of ['/usr/bin', '/bin', '/usr/local/bin']) {
        const candidate = path.join(dir, execId);
        if (fs.existsSync(candidate)) return candidate;
      }
      return `/usr/bin/${execId}`;
    }
    return execId;
  }

  getRegisteredExecutables() {
    if (Array.isArray(serverConfig.runs.registeredExecutables)) {
      return serverConfig.runs.registeredExecutables;
    }
    const allowed = Array.isArray(securityConfig.allowedExecutables)
      ? securityConfig.allowedExecutables
      : ['python3', 'node', 'bash', 'sh'];

    return allowed.map((raw) => {
      const id = path.basename(String(raw).trim());
      return {
        id,
        label: id,
        path: this._resolveExecutablePath(id),
        supportsWorkingDirectory: true,
        supportsEnv: true,
      };
    });
  }

  async getSchedulerStatus() {
    let readiness;
    try {
      readiness = await scxdClient.getReadiness();
      if (typeof readiness?.schedExtAvailable !== 'boolean') {
        throw new Error('Invalid scheduler readiness response');
      }
    } catch (err) {
      seLogger.warn(`[RunManager] Scheduler readiness probe failed: ${err.message}`);
      readiness = {
        schedExtAvailable: false,
        supervisorConnected: false,
        schedExtAttached: false,
        tracepointsAvailable: false,
        btfAvailable: false,
        cgroupV2Available: false,
        kernelVersion: os.release(),
        arch: os.arch(),
        reason: 'Scheduler readiness could not be verified.',
      };
    }
    const launchAvailable = Boolean(
      readiness.supervisorConnected || readiness.schedExtAvailable || scxdClient.isLocalLauncherAllowed()
    );
    const launchUnavailableReason = launchAvailable ? null : 'The run supervisor is unavailable.';
    return {
      ...readiness,
      launchAvailable,
      launchUnavailableReason,
      defaultPolicy: 'linux-default',
      executables: this.getRegisteredExecutables(),
      policies: RUN_POLICIES.map((p) => ({
        id: p.id,
        label: p.label,
        origin: p.origin,
        originLabel: p.originLabel,
        description: p.description,
        available: p.id === 'linux-default' ? launchAvailable : readiness.schedExtAvailable,
        unavailableReason:
          p.id === 'linux-default'
            ? launchUnavailableReason
            : readiness.schedExtAvailable ? null : readiness.reason,
      })),
    };
  }

  _resolveInterpreter(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.py') {
      return serverConfig.runs.python3Path;
    }
    if (ext === '.sh') {
      return serverConfig.runs.shPath;
    }
    throw new ValidationError(
      `Unsupported script type '${ext || 'none'}'. Only Python 3 (.py) and shell (.sh) scripts are supported.`
    );
  }

  _validateArguments(rawArgs) {
    if (rawArgs === undefined || rawArgs === null) return [];
    if (!Array.isArray(rawArgs)) {
      throw new ValidationError('Arguments must be an ordered array of strings');
    }
    return rawArgs.map((arg, idx) => {
      if (typeof arg !== 'string') {
        throw new ValidationError(`Argument at index ${idx} must be a string`);
      }
      if (/[\0\r\n]/.test(arg)) {
        throw new ValidationError(`Argument at index ${idx} contains forbidden control characters`);
      }
      return arg;
    });
  }

  _validateInboxScriptPath(rawFilePath) {
    if (!rawFilePath || typeof rawFilePath !== 'string' || !rawFilePath.trim()) {
      throw new ValidationError('File path is required');
    }
    if (/[\0\r\n]/.test(rawFilePath)) {
      throw new ValidationError('File path contains invalid control characters');
    }

    const inboxConfig = path.resolve(serverConfig.runs.inboxDir);
    const canonicalInbox = fs.existsSync(inboxConfig) ? fs.realpathSync(inboxConfig) : inboxConfig;
    const candidate = path.resolve(rawFilePath.trim());

    if (!isWithinDir(candidate, canonicalInbox) || candidate === canonicalInbox) {
      throw new ForbiddenError(
        `Access denied: '${candidate}' is outside the configured Bluetooth inbox (${canonicalInbox})`,
        ERROR_CODES.PERMISSION_DENIED
      );
    }

    let lstat;
    try {
      lstat = fs.lstatSync(candidate);
    } catch (_) {
      throw new NotFoundError(`Script file not found: '${candidate}'`);
    }

    if (lstat.isSymbolicLink()) {
      throw new ForbiddenError('Symbolic links are not allowed for Bluetooth script execution');
    }
    if (!lstat.isFile()) {
      throw new ValidationError('Selected path must be a regular file');
    }

    const realFile = fs.realpathSync(candidate);
    if (!isWithinDir(realFile, canonicalInbox) || realFile === canonicalInbox) {
      throw new ForbiddenError('Script path resolves outside the configured Bluetooth inbox');
    }

    return {
      resolvedPath: realFile,
      filename: path.basename(realFile),
      sizeBytes: lstat.size,
    };
  }

  _validateTransferState(transferId, resolvedPath) {
    if (!this._transferStore) return null;

    if (transferId) {
      const tr = this._transferStore.getById(transferId);
      if (!tr) {
        throw new NotFoundError(`Bluetooth transfer '${transferId}' not found`);
      }
      if (tr.status !== 'completed') {
        throw new ConflictError(
          `Bluetooth transfer '${tr.name}' is not completed (current status: ${tr.status})`
        );
      }
      if (tr.filePath && path.resolve(tr.filePath) !== path.resolve(resolvedPath)) {
        throw new ValidationError('Provided file path does not match the completed transfer path');
      }
      return tr;
    }

    const latest = this._transferStore.getLatestByPath(resolvedPath);
    if (latest && latest.status !== 'completed') {
      throw new ConflictError(
        `Bluetooth transfer for '${path.basename(resolvedPath)}' is incomplete (status: ${latest.status})`
      );
    }
    return latest || null;
  }

  _formatEvent(rawEvt, policyId) {
    const typeName = EVENT_TYPE_NAMES[rawEvt.type] || 'event';
    const isCustom = policyId !== 'linux-default';

    let detail = null;
    if (isCustom) {
      if (typeName === 'sjf_estimate_update') {
        detail = `SJF burst estimate ${formatNsMs(rawEvt.v1)} ms -> ${formatNsMs(rawEvt.v2)} ms`;
      } else if (typeName === 'aging_boost') {
        detail = `SJF aging boost after ${formatNsMs(rawEvt.v1)} ms runnable wait`;
      } else if (typeName === 'slice_expired') {
        detail =
          policyId === 'rr'
            ? `RR 5 ms slice expired (ran ${formatNsMs(rawEvt.v1)} ms)`
            : `FIFO 20 ms reevaluation (ran ${formatNsMs(rawEvt.v1)} ms, seq #${rawEvt.v2})`;
      } else if (typeName === 'idle_dispatch') {
        detail = 'Dispatched on idle CPU';
      } else if (typeName === 'idle_yield') {
        detail = `Idle yielded / 1 ms reeval (ran ${formatNsMs(rawEvt.v1)} ms)`;
      } else if (typeName === 'migration') {
        detail = `Migrated CPU ${rawEvt.prevCpu} -> CPU ${rawEvt.cpu}`;
      } else if (typeName === 'dispatch') {
        detail = `Dispatched on CPU ${rawEvt.cpu}`;
      } else if (typeName === 'sched_lost') {
        detail = 'sched_ext detached';
      }
    } else {
      if (typeName === 'migration') {
        detail = `Kernel migrated CPU ${rawEvt.prevCpu} -> CPU ${rawEvt.cpu}`;
      } else if (typeName === 'dispatch') {
        detail = `Kernel dispatched on CPU ${rawEvt.cpu}`;
      } else if (typeName === 'wakeup') {
        detail = `Kernel wakeup (target CPU ${rawEvt.cpu})`;
      }
    }

    return {
      tsNs: rawEvt.tsNs,
      pid: rawEvt.pid,
      cpu: rawEvt.cpu,
      prevCpu: rawEvt.prevCpu,
      type: typeName,
      detail,
    };
  }

  _buildSummary(run, rawState, readiness) {
    const stats = (rawState && rawState.stats) || {};
    const tl = this._timelines.get(run.id);
    const startMs = run.startedAt ? new Date(run.startedAt).getTime() : new Date(run.createdAt).getTime();
    const endMs = run.endedAt ? new Date(run.endedAt).getTime() : Date.now();
    const elapsedMs = Math.max(0, endMs - startMs);

    const hasTracepoints = Boolean(readiness && readiness.tracepointsAvailable);
    const hasCustomEvents = Boolean(readiness && readiness.schedExtAvailable) || run.policy !== 'linux-default';

    let telemetryAvailable = false;
    let telemetryMode = 'counters_only';
    let telemetryUnavailableReason =
      (rawState && rawState.telemetryUnavailableReason) ||
      'Scheduling timeline collection is unavailable on this host; showing lifecycle and available counters.';

    if (run.policy === 'linux-default') {
      if (hasTracepoints && !(rawState && rawState.telemetryUnavailableReason)) {
        telemetryAvailable = true;
        telemetryMode = 'kernel_tracepoints';
        telemetryUnavailableReason = null;
      }
    } else if (hasCustomEvents && !(rawState && rawState.telemetryUnavailableReason)) {
      telemetryAvailable = true;
      telemetryMode = 'sched_ext_ringbuf';
      telemetryUnavailableReason = null;
    }

    return {
      policy: run.policy,
      policyOrigin: run.policyOrigin,
      kernelVersion: run.kernelVersion || os.release(),
      elapsedMs,
      cpuTimeMs: Number(formatNsMs(stats.cpuTimeNs || 0)),
      runnableWaitMs: Number(formatNsMs(stats.waitTimeNs || 0)),
      dispatches: Number(stats.dispatches || 0),
      migrations: Number(stats.migrations || 0),
      wakeups: Number(stats.wakeups || 0),
      droppedEvents: Number(stats.droppedEvents || 0) + (tl ? tl.overflowDropped : 0),
      lastEstBurstMs:
        run.policy === 'sjf' && stats.lastEstBurstNs
          ? Number(formatNsMs(stats.lastEstBurstNs))
          : null,
      telemetryAvailable,
      telemetryMode,
      telemetryUnavailableReason,
    };
  }

  _appendEvents(run, rawEvents) {
    if (!this._timelines.has(run.id)) {
      this._timelines.set(run.id, {
        events: [],
        seenKeys: new Set(),
        overflowDropped: 0,
        lastDispatchCount: 0,
        lastDispatchAt: Date.now(),
      });
    }
    const tl = this._timelines.get(run.id);
    for (const rawEvt of rawEvents || []) {
      const key = `${rawEvt.tsNs}:${rawEvt.pid}:${rawEvt.type}:${rawEvt.cpu}`;
      if (tl.seenKeys.has(key)) continue;
      tl.seenKeys.add(key);
      if (tl.seenKeys.size > 1000) {
        const first = tl.seenKeys.values().next().value;
        tl.seenKeys.delete(first);
      }
      tl.events.push(this._formatEvent(rawEvt, run.policy));
      if (tl.events.length > MAX_TIMELINE_EVENTS) {
        tl.events.shift();
        tl.overflowDropped += 1;
      }
    }
    return tl.events;
  }

  async createRun({
    executableId = null,
    filePath = null,
    arguments: rawArgs = [],
    policy = 'linux-default',
    transferId = null,
    workingDirectory = null,
    env = null,
    user,
  }) {
    const store = this._requireStore();
    if (!user || !user.username) {
      throw new ForbiddenError('Authenticated user is required');
    }

    const hasExec = Boolean(executableId && String(executableId).trim());
    const hasScript = Boolean((filePath && String(filePath).trim()) || (transferId && String(transferId).trim()));

    if (hasExec && hasScript) {
      throw new ValidationError('Specify either executableId or transferId/filePath, not both');
    }
    if (!hasExec && !hasScript) {
      throw new ValidationError('Target executableId or completed transferId/filePath is required');
    }

    const normalizedPolicy = String(policy || 'linux-default').trim().toLowerCase();
    const policyDef = POLICY_MAP.get(normalizedPolicy);
    if (!policyDef) {
      throw new ValidationError(
        `Invalid scheduling policy '${policy}'. Must be one of: linux-default, fifo, sjf, rr, idle.`
      );
    }

    const readiness = await this.getSchedulerStatus();
    if (normalizedPolicy !== 'linux-default' && !readiness.schedExtAvailable) {
      throw new AppError(
        readiness.reason || 'Project-built sched_ext policies are currently unavailable',
        503,
        ERROR_CODES.SERVICE_UNAVAILABLE || 'SCHED_EXT_UNAVAILABLE',
        { policy: normalizedPolicy, reason: readiness.reason }
      );
    }

    const validArgs = this._validateArguments(rawArgs);

    const runId = `run_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const runDir = path.join(path.resolve(serverConfig.runs.baseDir), runId);
    const inputDir = path.join(runDir, 'input');
    const outputDir = path.join(runDir, 'output');

    let targetType = 'script';
    let resolvedExecId = null;
    let matchedTransfer = null;
    let sourceFilename = '';
    let sourcePath = '';
    let stagedPath = '';
    let interpreter = '';
    let launchScriptPath = null;
    let validCwd = null;
    let validEnv = {};

    if (hasExec) {
      targetType = 'executable';
      const cleanExecId = String(executableId).trim();
      const execDef = this.getRegisteredExecutables().find(
        (e) => e.id.toLowerCase() === cleanExecId.toLowerCase()
      );
      if (!execDef) {
        throw new ForbiddenError(
          `Executable '${cleanExecId}' is not in the server-registered executables list`,
          ERROR_CODES.COMMAND_NOT_ALLOWED
        );
      }

      validCwd = processValidator.validateCwd(workingDirectory);
      validEnv = processValidator.validateEnv(env);

      resolvedExecId = execDef.id;
      sourceFilename = execDef.label;
      sourcePath = execDef.path;
      stagedPath = execDef.path;
      interpreter = execDef.path;
      launchScriptPath = null;

      try {
        fs.mkdirSync(outputDir, { recursive: true, mode: 0o775 });
        try {
          fs.chmodSync(runDir, 0o755);
          fs.chmodSync(outputDir, 0o777);
        } catch (_) {}
      } catch (fsErr) {
        throw new ServiceUnavailableError(
          `Run workspace directory '${serverConfig.runs.baseDir}' is unavailable (${fsErr.code || fsErr.message}). Ensure RUNS_BASE_DIR is writable or run setup-sched-ext.sh.`
        );
      }
    } else {
      if (workingDirectory || (env && Object.keys(env).length > 0)) {
        throw new ValidationError(
          'Working directory and custom environment variables are only supported for executable targets'
        );
      }

      let effectiveFilePath = filePath ? String(filePath).trim() : '';
      if (!effectiveFilePath && transferId) {
        if (!this._transferStore) {
          throw new NotFoundError(`Bluetooth transfer '${transferId}' not found`);
        }
        const tr = this._transferStore.getById(transferId);
        if (!tr) {
          throw new NotFoundError(`Bluetooth transfer '${transferId}' not found`);
        }
        if (tr.status !== 'completed') {
          throw new ConflictError(
            `Bluetooth transfer '${tr.name}' is not completed (current status: ${tr.status})`
          );
        }
        effectiveFilePath = tr.filePath;
      }

      const validatedScript = this._validateInboxScriptPath(effectiveFilePath);
      matchedTransfer = this._validateTransferState(transferId, validatedScript.resolvedPath);
      interpreter = this._resolveInterpreter(validatedScript.resolvedPath);

      sourceFilename = validatedScript.filename;
      sourcePath = validatedScript.resolvedPath;
      stagedPath = path.join(inputDir, validatedScript.filename);
      launchScriptPath = stagedPath;

      try {
        fs.mkdirSync(inputDir, { recursive: true, mode: 0o755 });
        fs.mkdirSync(outputDir, { recursive: true, mode: 0o775 });
        fs.copyFileSync(validatedScript.resolvedPath, stagedPath);
        try {
          fs.chmodSync(runDir, 0o755);
          fs.chmodSync(inputDir, 0o755);
          fs.chmodSync(stagedPath, 0o644);
          fs.chmodSync(outputDir, 0o777); // Writable by unprivileged runner while isolated per runDir
        } catch (_) {}
      } catch (fsErr) {
        throw new ServiceUnavailableError(
          `Run workspace directory '${serverConfig.runs.baseDir}' is unavailable (${fsErr.code || fsErr.message}). Ensure RUNS_BASE_DIR is writable or run setup-sched-ext.sh.`
        );
      }
    }

    const now = new Date().toISOString();
    let run = store.createRun({
      id: runId,
      ownerId: user.id || null,
      ownerUsername: user.username,
      targetType,
      executableId: resolvedExecId,
      transferId: matchedTransfer ? matchedTransfer.id : transferId || null,
      sourceFilename,
      sourcePath,
      stagedPath,
      outputDir,
      workingDirectory: validCwd,
      env: validEnv,
      interpreter,
      arguments: validArgs,
      policy: policyDef.id,
      policyOrigin: policyDef.origin,
      state: 'Starting',
      activityStatus: policyDef.id === 'idle' ? 'Waiting for idle CPU' : 'Starting',
      kernelVersion: readiness.kernelVersion || os.release(),
      createdAt: now,
    });

    this._emit('run:update', run);

    try {
      const launch = await scxdClient.startRun({
        runId,
        interpreter,
        scriptPath: launchScriptPath,
        args: validArgs,
        outputDir,
        workingDir: validCwd || outputDir,
        env: validEnv,
        policyId: policyDef.numericId,
      });

      const startedAt = new Date().toISOString();

      if (launch.exited) {
        const endedAt = new Date().toISOString();
        const isSuccess = launch.exitCode === 0 && !launch.exitSignal;
        const failureReason = isSuccess
          ? null
          : launch.exitSignal
          ? `Terminated by signal ${launch.exitSignal}`
          : `Exited with non-zero code ${launch.exitCode}`;

        let rawState = null;
        try {
          rawState = await scxdClient.getRunState(runId);
        } catch (_) {}

        run = store.updateRun(runId, {
          pid: launch.pid,
          cgroupPath: launch.cgroupPath || null,
          state: isSuccess ? 'Completed' : 'Failed',
          activityStatus: null,
          exitCode: launch.exitCode ?? null,
          exitSignal: launch.exitSignal ? String(launch.exitSignal) : null,
          failureReason,
          startedAt,
          endedAt,
          summary: this._buildSummary({ ...run, startedAt, endedAt }, rawState, readiness),
        });
        run = await this._publishOutput(run);
        this._emit('run:terminal', run);
        return run;
      }

      run = store.updateRun(runId, {
        pid: launch.pid,
        cgroupPath: launch.cgroupPath || null,
        state: 'Running',
        activityStatus: policyDef.id === 'idle' ? 'Waiting for idle CPU' : 'Running',
        startedAt,
        summary: this._buildSummary(run, null, readiness),
      });

      this._emit('run:update', run);
      this._ensurePollingLoop();

      // Brief settle check for rapid-exit / immediate launch failure
      await new Promise((r) => setTimeout(r, 80));
      await this._pollSingleRun(run.id, readiness);
      return store.getRunById(runId);
    } catch (err) {
      const endedAt = new Date().toISOString();
      const failed = store.updateRun(runId, {
        state: 'Failed',
        activityStatus: null,
        failureReason: err.message || 'Interpreter launch failed',
        endedAt,
        summary: this._buildSummary({ ...run, endedAt }, null, readiness),
      });
      this._emit('run:terminal', await this._publishOutput(failed));
      throw new AppError(
        err.message || 'Interpreter launch failed',
        err.statusCode || 500,
        err.code || ERROR_CODES.PROCESS_SPAWN_FAILED,
        { run: failed }
      );
    }
  }

  _ensurePollingLoop() {
    if (this._pollTimer) return;
    this._pollTimer = setInterval(() => {
      this._pollActiveRuns().catch((err) => {
        seLogger.debug(`[RunManager] Poll error: ${err.message}`);
      });
    }, 350);
    if (this._pollTimer.unref) {
      this._pollTimer.unref();
    }
  }

  stopPollingLoop() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  async _pollActiveRuns() {
    if (this._polling || !this._runStore) return;
    this._polling = true;
    try {
      const active = this._runStore.listActiveRuns();
      if (active.length === 0) {
        this.stopPollingLoop();
        return;
      }
      const readiness = await scxdClient.getReadiness();
      for (const run of active) {
        await this._pollSingleRun(run.id, readiness);
      }
    } finally {
      this._polling = false;
    }
  }

  async _pollSingleRun(runId, readiness) {
    const store = this._requireStore();
    const run = store.getRunById(runId);
    if (!run || TERMINAL_STATES.has(run.state)) return;

    let rawState;
    try {
      rawState = await scxdClient.getRunState(runId);
    } catch (_) {
      return;
    }
    if (!rawState || !rawState.ok) return;

    this._appendEvents(run, rawState.events || []);
    const tl = this._timelines.get(run.id);

    // Track Idle waiting activity
    let activityStatus = run.activityStatus;
    const stats = rawState.stats || {};
    if (run.policy === 'idle' && !rawState.exited) {
      const disp = Number(stats.dispatches || 0);
      if (tl) {
        if (disp > tl.lastDispatchCount) {
          tl.lastDispatchCount = disp;
          tl.lastDispatchAt = Date.now();
          activityStatus = 'Executing on idle CPU';
        } else if (stats.activeQueued > 0 || Date.now() - tl.lastDispatchAt > 250) {
          activityStatus = 'Waiting for idle CPU';
        }
      }
    } else if (!rawState.exited) {
      activityStatus = 'Running';
    }

    if (rawState.schedulerLost && run.policy !== 'linux-default') {
      const endedAt = new Date().toISOString();
      const updated = store.updateRun(runId, {
        state: 'Failed',
        activityStatus: null,
        exitCode: rawState.exitCode ?? -1,
        exitSignal: rawState.exitSignal ? String(rawState.exitSignal) : null,
        failureReason: rawState.failureReason || 'sched_ext scheduler detached during run',
        endedAt,
        summary: this._buildSummary({ ...run, endedAt }, rawState, readiness),
      });
      this._emit('run:terminal', await this._publishOutput(updated));
      return;
    }

    if (rawState.exited) {
      const endedAt = new Date().toISOString();
      const stopRequested = Boolean(run.stopRequested || rawState.stopRequested);
      let nextState = 'Failed';
      let failureReason = rawState.failureReason || null;

      if (stopRequested) {
        nextState = 'Stopped';
        failureReason = null;
      } else if (rawState.exitCode === 0 && !rawState.exitSignal) {
        nextState = 'Completed';
        failureReason = null;
      } else if (!failureReason) {
        failureReason = rawState.exitSignal
          ? `Terminated by signal ${rawState.exitSignal}`
          : `Exited with non-zero code ${rawState.exitCode}`;
      }

      const updated = store.updateRun(runId, {
        state: nextState,
        activityStatus: null,
        pid: rawState.pid || run.pid,
        exitCode: rawState.exitCode ?? null,
        exitSignal: rawState.exitSignal ? String(rawState.exitSignal) : null,
        failureReason,
        endedAt,
        summary: this._buildSummary({ ...run, endedAt }, rawState, readiness),
      });
      this._emit('run:terminal', await this._publishOutput(updated));
      return;
    }

    const updated = store.updateRun(runId, {
      pid: rawState.pid || run.pid,
      activityStatus,
      summary: this._buildSummary(run, rawState, readiness),
    });
    this._emit('run:update', updated);
  }

  _assertOwner(run, user) {
    if (!run) {
      throw new NotFoundError('Run not found');
    }
    if (!user || !user.username || run.ownerUsername.toLowerCase() !== user.username.toLowerCase()) {
      throw new ForbiddenError('You are not authorized to access this run');
    }
  }

  listRuns(user, limit = 100, options) {
    const store = this._requireStore();
    if (!user || !user.username) {
      throw new ForbiddenError('Authenticated user is required');
    }
    if (options?.active) return store.listActiveRuns(user.username);
    if (options?.history) return store.listHistory(user.username, options);
    return store.listRunsByOwner(user.username, limit);
  }

  async getRunDetails(runId, user) {
    const store = this._requireStore();
    const run = store.getRunById(runId);
    this._assertOwner(run, user);

    if (!TERMINAL_STATES.has(run.state)) {
      const readiness = await scxdClient.getReadiness();
      await this._pollSingleRun(runId, readiness);
    }

    const tl = this._timelines.get(runId);
    const artifacts = await this.listArtifacts(runId, user);
    const freshRun = store.getRunById(runId);

    return {
      ...freshRun,
      timeline: tl ? tl.events : [],
      artifacts,
      resultsDirectory: this._usesPublishedOutput(freshRun) ? freshRun.outputDir : null,
    };
  }

  async stopRun(runId, user) {
    const store = this._requireStore();
    const run = store.getRunById(runId);
    this._assertOwner(run, user);

    if (TERMINAL_STATES.has(run.state)) {
      return run;
    }

    const updated = store.updateRun(runId, {
      stopRequested: true,
      activityStatus: 'Stopping workload...',
    });
    this._emit('run:update', updated);

    await scxdClient.stopRun(runId).catch((err) => {
      seLogger.warn(`[RunManager] stopRun RPC warning for ${runId}: ${err.message}`);
    });

    // Wait briefly for child exit so synchronous stops reflect Stopped when exited immediately
    await new Promise((r) => setTimeout(r, 150));
    const readiness = await scxdClient.getReadiness();
    await this._pollSingleRun(runId, readiness);
    return store.getRunById(runId);
  }

  _syncOutputArtifacts(run) {
    if (!run || !run.outputDir || !fs.existsSync(run.outputDir)) return [];
    const store = this._requireStore();
    try {
      const realOut = fs.realpathSync(run.outputDir);
      if (realOut !== path.resolve(run.outputDir)) return [];
      const entries = fs.readdirSync(realOut);

      for (const name of entries) {
        if (name.startsWith('.taskmgr-')) continue;
        const full = path.join(realOut, name);
        let lstat;
        try {
          lstat = fs.lstatSync(full);
        } catch (_) {
          continue;
        }
        if (lstat.isSymbolicLink() || !lstat.isFile()) continue;
        const existing = store.getArtifact(run.id, name);
        if (existing && existing.deletedAt) continue;
        store.upsertArtifact({
          runId: run.id,
          filename: name,
          filePath: full,
          sizeBytes: lstat.size,
        });
      }
      return store.listArtifacts(run.id);
    } catch (err) {
      seLogger.warn(`[RunManager] Could not inspect output artifacts for ${run.id}: ${err.message}`);
      return store.listArtifacts(run.id);
    }
  }

  async _publishOutput(run) {
    const pending = this._publishing.get(run.id);
    if (pending) return pending;
    const publication = this._publishOutputOnce(run);
    this._publishing.set(run.id, publication);
    try {
      return await publication;
    } finally {
      this._publishing.delete(run.id);
    }
  }

  async _publishOutputOnce(run) {
    if (process.platform === 'linux' && process.env.NODE_ENV !== 'test' &&
        !run.summary?.outputPublicationEmpty && path.resolve(run.outputDir) === path.resolve(serverConfig.runs.baseDir, run.id, 'output')) {
      const store = this._requireStore();
      try {
        const outputDir = await accountFiles.publish(run);
        run = store.updateRun(run.id, {
          ...(outputDir ? { outputDir } : {}),
          summary: { ...run.summary, outputPublicationEmpty: outputDir === null, outputPublicationError: null },
        });
      } catch (err) {
        seLogger.warn(`[RunManager] Output publication failed for ${run.id}: ${err.message}`);
        run = store.updateRun(run.id, {
          summary: { ...run.summary, outputPublicationError: 'Could not save results in your home folder.' },
        });
      }
    }
    this._syncOutputArtifacts(run);
    return run;
  }

  async migrateRunOutputs() {
    const store = this._requireStore();
    const failures = [];
    for (const run of store.listTerminalRuns()) {
      const updated = await this._publishOutput(run);
      if (updated.summary?.outputPublicationError) failures.push(run.id);
    }
    return failures;
  }

  async listArtifacts(runId, user) {
    const store = this._requireStore();
    let run = store.getRunById(runId);
    this._assertOwner(run, user);

    const isTerminal = TERMINAL_STATES.has(run.state);
    if (isTerminal) run = await this._publishOutput(run);
    let rows;
    if (this._usesPublishedOutput(run)) {
      const result = await accountFiles.access(user, 'browse', run.outputDir);
      const files = result.items.filter((item) => item.type === 'file');
      for (const file of files) {
        if (store.getArtifact(run.id, file.name)?.deletedAt) continue;
        store.upsertArtifact({ runId, filename: file.name, filePath: file.path, sizeBytes: file.size });
      }
      const currentNames = new Set(files.map((file) => file.name));
      rows = store.listArtifacts(run.id).filter((file) => currentNames.has(file.filename));
    } else {
      rows = this._syncOutputArtifacts(run);
    }

    return rows
      .filter((a) => !a.deletedAt && (this._usesPublishedOutput(run) || fs.existsSync(a.filePath)))
      .filter((a) => !accountFiles.isLegacyEmptyCapture(run, a, path.join(serverConfig.runs.baseDir, run.id, 'output')))
      .map((a) => ({
        ...a,
        deletable: isTerminal && Boolean(a.btSent),
      }));
  }

  _usesPublishedOutput(run) {
    return process.platform === 'linux' && process.env.NODE_ENV !== 'test' &&
      path.basename(path.dirname(run.outputDir)) === 'Runs' &&
      path.basename(path.dirname(path.dirname(run.outputDir))) === 'Task Manager' &&
      [run.id, accountFiles.resultFolderName(run)].includes(path.basename(run.outputDir));
  }

  _resolveSafeArtifactPath(run, filename) {
    if (
      !filename ||
      typeof filename !== 'string' ||
      filename.includes('/') ||
      filename.includes('\\') ||
      filename.includes('..') ||
      filename.includes('\0')
    ) {
      throw new ValidationError('Invalid artifact filename');
    }

    const realOut = fs.existsSync(run.outputDir) ? fs.realpathSync(run.outputDir) : path.resolve(run.outputDir);
    if (realOut !== path.resolve(run.outputDir)) {
      throw new ForbiddenError('Run output directory must not be a symbolic link');
    }
    const candidate = path.resolve(realOut, filename);
    if (!isWithinDir(candidate, realOut) || candidate === realOut) {
      throw new ForbiddenError('Artifact path escapes run output directory');
    }

    let lstat;
    try {
      lstat = fs.lstatSync(candidate);
    } catch (_) {
      throw new NotFoundError(`Artifact '${filename}' not found`);
    }
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new ForbiddenError('Artifact must be a regular non-symlink file');
    }

    const realFile = fs.realpathSync(candidate);
    if (!isWithinDir(realFile, realOut)) {
      throw new ForbiddenError('Artifact resolves outside run output directory');
    }

    return { resolvedPath: realFile, sizeBytes: lstat.size };
  }

  async sendArtifactViaBluetooth(runId, filename, mac, user) {
    const store = this._requireStore();
    const run = store.getRunById(runId);
    this._assertOwner(run, user);

    if (!mac || typeof mac !== 'string') {
      throw new ValidationError('Target Bluetooth MAC address is required');
    }

    const { resolvedPath, sizeBytes } = this._resolveSafeArtifactPath(run, filename);
    store.upsertArtifact({ runId, filename, filePath: resolvedPath, sizeBytes });

    let deviceName = mac;
    try {
      const info = await bluetoothManager.getDeviceInfo(mac);
      if (info && info.name) deviceName = info.name;
    } catch (_) {}

    let result;
    if (this._usesPublishedOutput(run)) {
      result = await accountFiles.withSnapshot(user, path.join(run.outputDir, filename),
        (snapshot) => bluetoothManager.sendFile(mac, snapshot, { trustedRunArtifact: true }));
    } else {
      result = await bluetoothManager.sendFile(mac, resolvedPath, { trustedRunArtifact: true });
    }
    if (result && result.success) {
      const updatedArtifact = store.markArtifactSent(runId, filename, { mac, deviceName });
      return {
        ...result,
        artifact: {
          ...updatedArtifact,
          deletable: TERMINAL_STATES.has(run.state) && Boolean(updatedArtifact.btSent),
        },
      };
    }

    return result;
  }

  async deleteArtifact(runId, filename, user) {
    const store = this._requireStore();
    const run = store.getRunById(runId);
    this._assertOwner(run, user);

    if (!TERMINAL_STATES.has(run.state)) {
      throw new ConflictError('Cannot delete artifacts while the run is still active');
    }

    const artifact = store.getArtifact(runId, filename);
    if (!artifact || !artifact.btSent) {
      throw new ConflictError(
        'Artifacts can only be explicitly deleted after confirmed Bluetooth transfer completion'
      );
    }

    const { resolvedPath } = this._resolveSafeArtifactPath(run, filename);
    if (this._usesPublishedOutput(run)) {
      await accountFiles.access(user, 'delete', path.join(run.outputDir, filename));
    } else {
      fs.unlinkSync(resolvedPath);
    }
    const deleted = store.markArtifactDeleted(runId, filename);

    return {
      deleted: true,
      runId,
      filename,
      artifact: deleted,
    };
  }

  /**
   * Reconcile active runs in SQLite against supervisor after backend restart.
   */
  async reconcileActiveRuns() {
    if (!this._runStore) return [];
    const activeRuns = this._runStore.listActiveRuns();
    const reconciled = [];
    const readiness = await scxdClient.getReadiness();

    for (const run of activeRuns) {
      const alive = await scxdClient.isRunAlive(run);
      if (alive) {
        this._ensurePollingLoop();
        reconciled.push({ id: run.id, state: run.state, action: 'reattached' });
      } else {
        const endedAt = new Date().toISOString();
        const updated = this._runStore.updateRun(run.id, {
          state: 'Failed',
          activityStatus: null,
          failureReason: 'Run unrecoverable after backend restart',
          endedAt,
          summary: this._buildSummary({ ...run, endedAt }, null, readiness),
        });
        await this._publishOutput(updated);
        reconciled.push({ id: run.id, state: 'Failed', action: 'marked_failed' });
      }
    }

    return reconciled;
  }
}

module.exports = new RunManager();
