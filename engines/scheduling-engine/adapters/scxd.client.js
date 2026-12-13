/**
 * Privileged Local Supervisor Client (SE)
 * Communicates over a narrow local Unix domain socket with taskmgr-scxd,
 * and supports safe local Linux Default fallback + test transport injection.
 * Raspberry Pi Task Manager — Scheduling Engine
 */

const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const serverConfig = require('../../../config/server.config');
const { seLogger } = require('../../../shared/logger/engineLogger');
const { AppError, ServiceUnavailableError } = require('../../../shared/errors/AppError');
const { ERROR_CODES } = require('../../../shared/errors/errorCodes');

class ScxdClient {
  constructor() {
    this._mockTransport = null;
    this._localRuns = new Map();
  }

  /**
   * Inject a mock transport for unit/e2e tests.
   * @param {object|null} transport
   */
  setMockTransport(transport) {
    this._mockTransport = transport;
  }

  _sendRpc(payload, timeoutMs = 4000) {
    if (this._mockTransport) {
      return this._mockTransport.request(payload);
    }

    const socketPath = serverConfig.runs.scxdSocketPath;
    return new Promise((resolve, reject) => {
      const makeUnavailable = (msg) => {
        const err = new ServiceUnavailableError(msg);
        err.code = 'SUPERVISOR_UNAVAILABLE';
        return err;
      };

      if (process.platform !== 'linux' || !fs.existsSync(socketPath)) {
        return reject(makeUnavailable(`Supervisor socket not available at ${socketPath}`));
      }

      const client = net.createConnection({ path: socketPath });
      let data = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          client.destroy();
          reject(makeUnavailable('Supervisor daemon RPC timed out'));
        }
      }, timeoutMs);

      client.on('connect', () => {
        client.write(JSON.stringify(payload) + '\n');
      });

      client.on('data', (chunk) => {
        data += chunk.toString();
        const nl = data.indexOf('\n');
        if (nl !== -1 && !settled) {
          settled = true;
          clearTimeout(timer);
          client.end();
          try {
            resolve(JSON.parse(data.slice(0, nl)));
          } catch (err) {
            reject(new AppError(`Invalid JSON from supervisor: ${err.message}`, 500, ERROR_CODES.INTERNAL_ERROR));
          }
        }
      });

      client.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (['ECONNREFUSED', 'ENOENT', 'EACCES', 'ECONNRESET'].includes(err.code)) {
            reject(
              makeUnavailable(
                `Isolated supervisor daemon (taskmgr-scxd) is not responding at ${socketPath} (${err.code})`
              )
            );
          } else {
            reject(err);
          }
        }
      });
    });
  }

  /**
   * Probe target kernel, architecture, BTF, cgroup v2, and BPF interfaces.
   */
  async getReadiness() {
    if (this._mockTransport && typeof this._mockTransport.getReadiness === 'function') {
      return this._mockTransport.getReadiness();
    }

    const kernelVersion = os.release();
    const arch = os.arch();

    if (process.platform !== 'linux') {
      return {
        schedExtAvailable: false,
        schedExtAttached: false,
        tracepointsAvailable: false,
        btfAvailable: false,
        cgroupV2Available: false,
        supervisorConnected: false,
        kernelVersion,
        arch,
        reason: `sched_ext is only supported on Linux 6.12+ (current host OS: ${process.platform})`,
      };
    }

    try {
      const res = await this._sendRpc({ op: 'get_readiness' }, 2000);
      if (res && res.ok) {
        return {
          schedExtAvailable: Boolean(res.schedExtAvailable),
          schedExtAttached: Boolean(res.schedExtAttached),
          tracepointsAvailable: Boolean(res.tracepointsAvailable),
          btfAvailable: Boolean(res.btfAvailable),
          cgroupV2Available: Boolean(res.cgroupV2Available),
          supervisorConnected: true,
          kernelVersion: res.kernelVersion || kernelVersion,
          arch: res.arch || arch,
          reason: res.reason || null,
        };
      }
    } catch (_) {
      // Fall through to direct sysfs diagnosis when daemon is absent
    }

    const btfAvailable = fs.existsSync('/sys/kernel/btf/vmlinux');
    const cgroupV2Available = fs.existsSync('/sys/fs/cgroup/cgroup.controllers');
    const schedExtSysfs = fs.existsSync('/sys/kernel/sched_ext');
    const parts = kernelVersion.split('.').map((n) => parseInt(n, 10));
    const kernelSupported = parts[0] > 6 || (parts[0] === 6 && (parts[1] || 0) >= 12);

    let reason = `Privileged supervisor daemon is not running at ${serverConfig.runs.scxdSocketPath}`;
    if (!kernelSupported) {
      reason = `Kernel ${kernelVersion} does not support sched_ext (Linux 6.12+ required)`;
    } else if (!btfAvailable) {
      reason = 'Kernel BTF (/sys/kernel/btf/vmlinux) is unavailable';
    } else if (!cgroupV2Available) {
      reason = 'Unified cgroup v2 hierarchy is not mounted at /sys/fs/cgroup';
    } else if (!schedExtSysfs) {
      reason = `CONFIG_SCHED_CLASS_EXT is disabled in kernel ${kernelVersion}`;
    }

    return {
      schedExtAvailable: false,
      schedExtAttached: false,
      tracepointsAvailable: false,
      btfAvailable,
      cgroupV2Available,
      supervisorConnected: false,
      kernelVersion,
      arch,
      reason,
    };
  }

  _isLocalLauncherAllowed() {
    if (process.env.NODE_ENV === 'production') {
      return false;
    }
    if (process.env.NODE_ENV === 'test') {
      return true;
    }
    return process.env.ALLOW_LOCAL_RUN_LAUNCHER === 'true' || Boolean(serverConfig.runs.allowLocalRunLauncher);
  }

  /**
   * Launch a run under taskmgr-scxd, or under local supervisor only when explicitly permitted for dev/test.
   */
  async startRun({
    runId,
    interpreter,
    scriptPath = null,
    args = [],
    outputDir,
    workingDir = null,
    env = {},
    policyId,
  }) {
    if (this._mockTransport && typeof this._mockTransport.startRun === 'function') {
      return this._mockTransport.startRun({
        runId,
        interpreter,
        scriptPath,
        args,
        outputDir,
        workingDir,
        env,
        policyId,
      });
    }

    const effectiveCwd = workingDir || outputDir;
    const envPairs = Object.entries(env || {}).map(([k, v]) => `${k}=${v}`);

    if (process.platform === 'linux') {
      const socketPath = serverConfig.runs.scxdSocketPath;
      if (fs.existsSync(socketPath)) {
        const res = await this._sendRpc({
          op: 'create_run',
          runId,
          interpreter,
          scriptPath: scriptPath || '',
          args,
          outputDir,
          workingDir: effectiveCwd,
          env: envPairs,
          policyId,
        });
        if (!res || !res.ok) {
          const err = new Error((res && res.error) || 'Failed to launch run via supervisor daemon');
          err.code = 'PROCESS_SPAWN_FAILED';
          err.statusCode = 500;
          throw err;
        }
        return {
          supervisedBy: 'scxd',
          pid: res.pid,
          cgroupId: res.cgroupId,
          cgroupPath: res.cgroupPath,
          exited: Boolean(res.exited),
          exitCode: res.exitCode ?? null,
          exitSignal: res.exitSignal ? String(res.exitSignal) : null,
        };
      }

      if (!this._isLocalLauncherAllowed()) {
        const err = new Error(
          `Isolated supervisor daemon (taskmgr-scxd) is unavailable at ${socketPath}; cannot execute workload safely`
        );
        err.code = 'SUPERVISOR_UNAVAILABLE';
        err.statusCode = 503;
        throw err;
      }
    } else if (!this._isLocalLauncherAllowed()) {
      const err = new Error(
        'Isolated supervisor daemon (taskmgr-scxd) is required in this environment and is unavailable on this host'
      );
      err.code = 'SUPERVISOR_UNAVAILABLE';
      err.statusCode = 503;
      throw err;
    }

    if (policyId !== 0) {
      const readiness = await this.getReadiness();
      const err = new Error(readiness.reason || 'Custom sched_ext policies are unavailable');
      err.code = 'SCHED_EXT_UNAVAILABLE';
      err.statusCode = 503;
      throw err;
    }

    // Local node supervisor fallback (explicitly gated to dev/test use only)
    const runParentDir = path.dirname(outputDir);
    const outLog = path.join(runParentDir, 'supervisor-stdout.log');
    const errLog = path.join(runParentDir, 'supervisor-stderr.log');
    const outFd = fs.openSync(outLog, 'w');
    const errFd = fs.openSync(errLog, 'w');

    const safeEnv = {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      LANG: process.env.LANG || 'C.UTF-8',
      ...(env || {}),
      TASK_MANAGER_OUTPUT_DIR: outputDir,
      HOME: outputDir,
    };

    const spawnArgs = scriptPath ? [scriptPath, ...(args || [])] : [...(args || [])];

    return new Promise((resolve, reject) => {
      let settled = false;
      const child = spawn(interpreter, spawnArgs, {
        cwd: effectiveCwd,
        env: safeEnv,
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['ignore', outFd, errFd],
      });

      const entry = {
        runId,
        pid: child.pid || null,
        active: Boolean(child.pid),
        exited: false,
        stopRequested: false,
        schedulerLost: false,
        exitCode: null,
        exitSignal: null,
        failureReason: null,
        startedAtMs: Date.now(),
        endedAtMs: null,
        child,
      };

      this._localRuns.set(runId, entry);

      const finishResolve = () => {
        if (settled) return;
        settled = true;
        resolve({
          supervisedBy: 'local',
          pid: entry.pid,
          cgroupId: null,
          cgroupPath: null,
          exited: entry.exited,
          exitCode: entry.exitCode,
          exitSignal: entry.exitSignal,
        });
      };

      child.on('error', (err) => {
        try { fs.closeSync(outFd); } catch (_) {}
        try { fs.closeSync(errFd); } catch (_) {}
        entry.active = false;
        entry.exited = true;
        entry.exitCode = -1;
        entry.failureReason = `Interpreter launch failed (${interpreter}): ${err.message}`;
        entry.endedAtMs = Date.now();
        if (!settled) {
          settled = true;
          const spawnErr = new Error(entry.failureReason);
          spawnErr.code = 'PROCESS_SPAWN_FAILED';
          spawnErr.statusCode = 500;
          reject(spawnErr);
        }
      });

      child.on('exit', (code, signal) => {
        try { fs.closeSync(outFd); } catch (_) {}
        try { fs.closeSync(errFd); } catch (_) {}
        entry.active = false;
        entry.exited = true;
        entry.exitCode = code !== null ? code : -1;
        entry.exitSignal = signal || null;
        entry.endedAtMs = Date.now();
        if (signal && !entry.stopRequested) {
          entry.failureReason = `Workload terminated by signal ${signal}`;
        } else if (code !== 0 && code !== null && !entry.stopRequested) {
          entry.failureReason = `Workload exited with non-zero code ${code}`;
        }
        finishResolve();
      });

      if (child.pid) {
        // Allow async spawn 'error' or immediate exit to settle before reporting started
        setTimeout(finishResolve, 40);
      }
    });
  }

  async stopRun(runId) {
    if (this._mockTransport && typeof this._mockTransport.stopRun === 'function') {
      return this._mockTransport.stopRun(runId);
    }

    const local = this._localRuns.get(runId);
    if (local) {
      local.stopRequested = true;
      if (local.active && local.pid) {
        try {
          if (process.platform !== 'win32') {
            process.kill(-local.pid, 'SIGTERM');
          } else {
            local.child.kill('SIGTERM');
          }
        } catch (err) {
          seLogger.debug(`[ScxdClient] SIGTERM error for ${runId}: ${err.message}`);
        }
        setTimeout(() => {
          if (local.active && local.pid) {
            try {
              if (process.platform !== 'win32') {
                process.kill(-local.pid, 'SIGKILL');
              } else {
                local.child.kill('SIGKILL');
              }
            } catch (_) {}
          }
        }, 400).unref();
      }
      return { ok: true };
    }

    return this._sendRpc({ op: 'stop_run', runId });
  }

  async getRunState(runId) {
    if (this._mockTransport && typeof this._mockTransport.getRunState === 'function') {
      return this._mockTransport.getRunState(runId);
    }

    const local = this._localRuns.get(runId);
    if (local) {
      let cpuTimeNs = 0;
      if (local.pid && process.platform === 'linux') {
        try {
          const statRaw = fs.readFileSync(`/proc/${local.pid}/stat`, 'utf8');
          const rparen = statRaw.lastIndexOf(')');
          const fields = statRaw.slice(rparen + 2).split(/\s+/);
          const utime = parseInt(fields[11] || '0', 10);
          const stime = parseInt(fields[12] || '0', 10);
          cpuTimeNs = (utime + stime) * 10 * 1000 * 1000; // 100Hz USER_HZ fallback
        } catch (_) {}
      } else {
        const end = local.endedAtMs || Date.now();
        cpuTimeNs = Math.max(0, end - local.startedAtMs) * 1000 * 1000;
      }

      return {
        ok: true,
        active: local.active,
        exited: local.exited,
        pid: local.pid,
        stopRequested: local.stopRequested,
        schedulerLost: false,
        exitCode: local.exitCode,
        exitSignal: local.exitSignal,
        failureReason: local.failureReason || '',
        stats: {
          cpuTimeNs,
          waitTimeNs: 0,
          dispatches: 0,
          migrations: 0,
          wakeups: 0,
          droppedEvents: 0,
          lastEstBurstNs: 0,
          activeQueued: 0,
        },
        events: [],
        telemetryUnavailableReason:
          'Kernel scheduling event collection is unavailable under local fallback supervisor; showing lifecycle and available counters.',
      };
    }

    return this._sendRpc({ op: 'get_run_state', runId });
  }

  async isRunAlive(run) {
    if (this._mockTransport && typeof this._mockTransport.isRunAlive === 'function') {
      return this._mockTransport.isRunAlive(run);
    }
    try {
      const state = await this.getRunState(run.id);
      return Boolean(state && state.ok && state.active);
    } catch (_) {
      return false;
    }
  }
}

module.exports = new ScxdClient();
