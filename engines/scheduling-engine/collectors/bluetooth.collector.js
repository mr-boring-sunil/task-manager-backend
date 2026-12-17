/**
 * Bluetooth Collector (SE)
 * Wraps BlueZ bluetoothctl & obexctl CLIs for Bluetooth adapter, device, pairing, and OBEX file transfer operations.
 * Raspberry Pi Task Manager — Scheduling Engine
 *
 * Security model:
 *  - MAC addresses are strictly validated before any spawn call.
 *  - Commands are always passed as array arguments to child_process.spawn (never shell-interpolated).
 *  - Shell option is always false.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const fileManager = require('../managers/file.manager');
const serverConfig = require('../../../config/server.config');
const { seLogger } = require('../../../shared/logger/engineLogger');
const { ServiceUnavailableError } = require('../../../shared/errors/AppError');

const SUPPORTED_SCRIPT_EXTENSIONS = new Set(['.py', '.sh']);

const MAC_REGEX = /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/;
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_SCAN_DURATION_SEC = 8;

/**
 * Validate a Bluetooth MAC address string.
 */
function validateMac(mac) {
  if (!mac || !MAC_REGEX.test(mac)) {
    const err = new Error(`Invalid Bluetooth MAC address: "${mac}"`);
    err.code = 'BT_INVALID_MAC';
    throw err;
  }
  return mac.toUpperCase();
}

/**
 * Run a single bluetoothctl command and capture its stdout.
 */
function runBluetoothctl(args, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'linux') {
      const err = new ServiceUnavailableError('Bluetooth adapter not available on this host OS');
      err.code = 'BT_NOT_AVAILABLE';
      return reject(err);
    }

    let stdout = '';
    let timedOut = false;

    const child = spawn('bluetoothctl', args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      const err = new ServiceUnavailableError('bluetoothctl command timed out');
      err.code = 'BT_TIMEOUT';
      reject(err);
    }, timeoutMs);

    child.stdout.on('data', (data) => { stdout += data.toString(); });
    child.stderr.on('data', () => {});

    child.on('close', () => {
      clearTimeout(timer);
      if (timedOut) return;
      resolve(stdout);
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      if (err.code === 'ENOENT') {
        const unavailableErr = new ServiceUnavailableError('bluetoothctl not found. Install bluez: sudo apt install bluez');
        unavailableErr.code = 'BT_NOT_AVAILABLE';
        reject(unavailableErr);
      } else {
        const spawnErr = new ServiceUnavailableError(err.message || 'Bluetooth CLI execution failed');
        spawnErr.code = 'BT_SPAWN_ERROR';
        reject(spawnErr);
      }
    });
  });
}

/**
 * Parse `bluetoothctl show` output into a structured adapter state.
 */
function parseAdapterShow(output) {
  const powered      = /Powered:\s*yes/i.test(output);
  const discoverable = /Discoverable:\s*yes/i.test(output);
  const pairable     = /Pairable:\s*yes/i.test(output);
  const addrMatch    = output.match(/Controller\s+([0-9A-F:]{17})/i);
  const nameMatch    = output.match(/Name:\s*(.+)/i);
  const aliasMatch   = output.match(/Alias:\s*(.+)/i);

  return {
    address:      addrMatch  ? addrMatch[1].toUpperCase() : 'Unknown',
    name:         aliasMatch ? aliasMatch[1].trim() : (nameMatch ? nameMatch[1].trim() : 'Bluetooth Adapter'),
    powered,
    discoverable,
    pairable,
  };
}

/**
 * Parse a list of devices from bluetoothctl output.
 * Lines like: "Device AA:BB:CC:DD:EE:FF DeviceName"
 */
function parseDeviceList(output) {
  const map = new Map();
  const lines = output.split('\n');
  for (const line of lines) {
    // Strip ANSI escape sequences if any
    const clean = line.replace(/\x1B\[[0-9;]*[A-Za-z]/g, '');
    const match = clean.match(/Device\s+([0-9A-F:]{17})\s+(.*)/i);
    if (match) {
      const mac = match[1].toUpperCase();
      const name = match[2].trim() || 'Unknown Device';
      if (!map.has(mac) || (name !== 'Unknown Device' && map.get(mac).name === 'Unknown Device')) {
        map.set(mac, {
          mac,
          name,
          connected: false,
          paired:    false,
          trusted:   false,
        });
      }
    }
  }
  return Array.from(map.values());
}

/**
 * Parse `bluetoothctl info <MAC>` output into a device detail object.
 */
function parseDeviceInfo(mac, output) {
  const nameMatch  = output.match(/Name:\s*(.+)/i);
  const aliasMatch = output.match(/Alias:\s*(.+)/i);
  const classMatch = output.match(/Class:\s*(.+)/i);
  const iconMatch  = output.match(/Icon:\s*(.+)/i);
  const rssiMatch  = output.match(/RSSI:\s*(-?\d+)/i);

  return {
    mac:       mac.toUpperCase(),
    name:      aliasMatch ? aliasMatch[1].trim() : (nameMatch ? nameMatch[1].trim() : 'Unknown Device'),
    connected: /Connected:\s*yes/i.test(output),
    paired:    /Paired:\s*yes/i.test(output),
    trusted:   /Trusted:\s*yes/i.test(output),
    blocked:   /Blocked:\s*yes/i.test(output),
    class:     classMatch ? classMatch[1].trim() : undefined,
    icon:      iconMatch  ? iconMatch[1].trim()  : undefined,
    rssi:      rssiMatch  ? parseInt(rssiMatch[1], 10) : undefined,
  };
}

class BluetoothCollector {
  constructor() {
    this._pendingTransfers = new Map();
    this._agentProcess = null;
    this._agentRestartTimer = null;
    this._autoAccept = false;
    this._transferStore = null;

    if (process.platform === 'linux') {
      this._ensureObexServiceAndProfile().then(() => {
        this._startObexAgent();
      }).catch((err) => {
        seLogger.warn(`[BT Collector] Setup OBEX error: ${err.message}`);
        this._startObexAgent();
      });
    }
  }

  setTransferStore(store) {
    this._transferStore = store;
  }

  _persistTransfer(record) {
    if (this._transferStore && typeof this._transferStore.upsertTransfer === 'function') {
      try {
        this._transferStore.upsertTransfer(record);
      } catch (err) {
        seLogger.warn(`[BT Collector] Failed persisting transfer ${record.id}: ${err.message}`);
      }
    }
  }

  /**
   * Ensure user obex.service is active and OBEX Object Push (00001105) profile is registered
   * with BlueZ bluetoothd. Works around upstream BlueZ #2315 initialization race condition.
   */
  async _ensureObexServiceAndProfile() {
    try {
      // 1. Ensure user obex.service is started
      await new Promise((resolve) => {
        const child = spawn('systemctl', ['--user', 'start', 'obex'], { stdio: 'ignore' });
        child.on('close', resolve);
        child.on('error', resolve);
      });

      // 2. Check if 00001105 (OBEX Object Push) is registered in bluetoothd
      const showOut = await runBluetoothctl(['show'], 4000).catch(() => '');
      if (!/00001105/i.test(showOut)) {
        seLogger.info('[BT Collector] OBEX Object Push (00001105) not registered. Triggering bluetooth daemon refresh to resolve BlueZ #2315 race...');
        await new Promise((resolve) => {
          const child = spawn('sudo', ['-n', 'systemctl', 'restart', 'bluetooth'], { stdio: 'ignore' });
          child.on('close', resolve);
          child.on('error', resolve);
        });
        // Brief pause for bluetooth adapter to re-initialize
        await new Promise((res) => setTimeout(res, 1500));
      }
    } catch (err) {
      seLogger.warn(`[BT Collector] _ensureObexServiceAndProfile warning: ${err.message}`);
    }
  }

  /**
   * Launch background Python OBEX agent to intercept incoming push transfers
   * and allow Accept / Reject prompt on the dashboard.
   */
  _startObexAgent() {
    const scriptPath = path.join(__dirname, 'obex_agent.py');
    if (!fs.existsSync(scriptPath)) return;

    const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
    const env = {
      ...process.env,
      BLUETOOTH_INBOX_DIR: serverConfig.runs.inboxDir,
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`,
      DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=/run/user/${uid}/bus`,
    };

    try {
      this._agentProcess = spawn('python3', [scriptPath], {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stdoutBuf = '';
      this._agentProcess.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString();
        const lines = stdoutBuf.split('\n');
        stdoutBuf = lines.pop();

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const msg = JSON.parse(trimmed);
            this._handleAgentMessage(msg);
          } catch (_) {}
        }
      });

      this._agentProcess.stderr.on('data', (d) => {
        seLogger.debug(`[OBEX Agent STDERR] ${d.toString().trim()}`);
      });

      this._agentProcess.on('close', (code) => {
        seLogger.warn(`[BT Collector] OBEX Agent exited with code ${code}`);
        this._agentProcess = null;
        if (process.platform === 'linux') {
          clearTimeout(this._agentRestartTimer);
          this._agentRestartTimer = setTimeout(() => this._startObexAgent(), 5000);
        }
      });

      this._agentProcess.on('error', (err) => {
        seLogger.warn(`[BT Collector] Failed to spawn OBEX Agent: ${err.message}`);
      });
    } catch (err) {
      seLogger.warn(`[BT Collector] Failed to initialize OBEX Agent: ${err.message}`);
    }
  }

  _handleAgentMessage(msg) {
    if (msg.type === 'INCOMING_REQUEST' && msg.data) {
      seLogger.info(
        `[BT Collector] Incoming Bluetooth transfer: "${msg.data.name}" (${msg.data.size} bytes) from ${msg.data.deviceName} (${msg.data.deviceMac})`
      );
      this._pendingTransfers.set(msg.data.id, msg.data);
      this._persistTransfer({
        id: msg.data.id,
        transferPath: msg.data.transferPath,
        name: msg.data.name,
        filePath: msg.data.targetPath,
        size: msg.data.size || 0,
        type: msg.data.type,
        deviceMac: msg.data.deviceMac,
        deviceName: msg.data.deviceName,
        status: 'pending',
        createdAt: new Date().toISOString(),
      });

      if (this._autoAccept) {
        seLogger.info(`[BT Collector] Auto-accepting transfer ${msg.data.id}`);
        this.acceptTransfer(msg.data.id);
      }
    } else if (msg.type === 'TRANSFER_COMPLETED' && msg.id) {
      this._pendingTransfers.delete(msg.id);
      this._persistTransfer({
        id: msg.id,
        name: msg.name,
        filePath: msg.path,
        size: msg.size,
        deviceMac: msg.deviceMac,
        deviceName: msg.deviceName,
        status: 'completed',
        completedAt: new Date().toISOString(),
      });
    } else if (msg.type === 'TRANSFER_FAILED' && msg.id) {
      this._pendingTransfers.delete(msg.id);
      this._persistTransfer({
        id: msg.id,
        status: 'failed',
        error: msg.error || 'Transfer failed',
        completedAt: new Date().toISOString(),
      });
    } else if (
      msg.type === 'TRANSFER_TIMEOUT' ||
      msg.type === 'DECISION_APPLIED' ||
      msg.type === 'TRANSFER_CANCELLED'
    ) {
      if (msg.id) {
        this._pendingTransfers.delete(msg.id);
        if (msg.type === 'TRANSFER_TIMEOUT') {
          this._persistTransfer({
            id: msg.id,
            status: 'timed_out',
            completedAt: new Date().toISOString(),
          });
        }
      }
    }
  }

  /**
   * Get list of pending incoming transfer requests waiting for user decision.
   */
  getPendingTransfers() {
    return Array.from(this._pendingTransfers.values());
  }

  /**
   * Accept an incoming file transfer request by ID.
   */
  acceptTransfer(id) {
    const item = this._pendingTransfers.get(id);
    if (!item) {
      return { success: false, error: 'Transfer request not found or has expired' };
    }

    if (this._agentProcess && this._agentProcess.stdin) {
      try {
        this._agentProcess.stdin.write(
          JSON.stringify({
            type: 'DECISION',
            id,
            decision: 'accept',
            targetPath: item.targetPath,
          }) + '\n'
        );
      } catch (err) {
        return { success: false, error: err.message };
      }
    }
    this._pendingTransfers.delete(id);
    this._persistTransfer({
      id,
      name: item.name,
      filePath: item.targetPath,
      status: 'accepted',
    });
    return { success: true, id, name: item.name };
  }

  /**
   * Reject an incoming file transfer request by ID.
   */
  rejectTransfer(id) {
    const item = this._pendingTransfers.get(id);
    if (this._agentProcess && this._agentProcess.stdin) {
      try {
        this._agentProcess.stdin.write(
          JSON.stringify({
            type: 'DECISION',
            id,
            decision: 'reject',
          }) + '\n'
        );
      } catch (_) {}
    }
    this._pendingTransfers.delete(id);
    if (item) {
      this._persistTransfer({
        id,
        name: item.name,
        filePath: item.targetPath,
        status: 'rejected',
        completedAt: new Date().toISOString(),
      });
    }
    return { success: true, id, name: item?.name };
  }

  /**
   * Get auto-accept state.
   */
  getAutoAccept() {
    return this._autoAccept;
  }

  /**
   * Toggle auto-accept mode for incoming file transfers.
   */
  setAutoAccept(enabled) {
    this._autoAccept = Boolean(enabled);
    return this._autoAccept;
  }

  /**
   * Get Bluetooth adapter powered/discoverable state.
   */
  async getPoweredState() {
    seLogger.debug('[BT Collector] getPoweredState');
    const output = await runBluetoothctl(['show']);
    return parseAdapterShow(output);
  }

  /**
   * Toggle adapter discoverable mode so other devices (phones/PCs) can find the Pi.
   * @param {boolean} enabled
   */
  async setDiscoverable(enabled) {
    seLogger.info(`[BT Collector] setDiscoverable(${enabled})`);
    await runBluetoothctl(['discoverable', enabled ? 'on' : 'off']);
    if (enabled) {
      await runBluetoothctl(['pairable', 'on']).catch(() => {});
    }
    return this.getPoweredState();
  }

  /**
   * Enrich a list of basic { mac, name } devices with `bluetoothctl info <mac>`.
   */
  async _enrichDevices(devices) {
    const enriched = await Promise.all(
      devices.map(async (d) => {
        try {
          const infoOut = await runBluetoothctl(['info', d.mac], 3000);
          if (infoOut && infoOut.includes('Device')) {
            return parseDeviceInfo(d.mac, infoOut);
          }
        } catch (_) {}
        return d;
      })
    );
    return enriched;
  }

  /**
   * Scan for nearby Bluetooth devices using standard OS scan duration.
   * Waits for the scan window, then lists & enriches discovered devices.
   */
  async scanDevices(durationSec = DEFAULT_SCAN_DURATION_SEC) {
    if (process.platform !== 'linux') {
      const err = new ServiceUnavailableError('Bluetooth adapter not available on this host OS');
      err.code = 'BT_NOT_AVAILABLE';
      throw err;
    }

    const bounded = Math.max(5, Math.min(20, durationSec));
    seLogger.info(`[BT Collector] scanDevices for ${bounded}s`);

    const rawOutput = await new Promise((resolve, reject) => {
      let stdout = '';
      const child = spawn('bluetoothctl', [], {
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      child.stderr.on('data', () => {});

      child.on('error', (err) => {
        if (err.code === 'ENOENT') {
          const unavailableErr = new ServiceUnavailableError('bluetoothctl not found. Install bluez: sudo apt install bluez');
          unavailableErr.code = 'BT_NOT_AVAILABLE';
          reject(unavailableErr);
        } else {
          const spawnErr = new ServiceUnavailableError(err.message || 'Bluetooth CLI execution failed');
          spawnErr.code = 'BT_SPAWN_ERROR';
          reject(spawnErr);
        }
      });

      let started = false;
      const startScan = () => {
        if (started) return;
        started = true;
        try {
          child.stdin.write('power on\n');
          child.stdin.write('scan on\n');
        } catch (_) {}
      };

      child.stdout.on('data', (data) => {
        const text = data.toString();
        stdout += text;
        if (!started && text.includes('bluetoothctl')) {
          setTimeout(startScan, 200);
        }
      });

      // Fallback if prompt wasn't matched
      setTimeout(startScan, 600);

      const stopTimer = setTimeout(() => {
        try {
          child.stdin.write('scan off\n');
          child.stdin.write('devices\n');
          child.stdin.write('exit\n');
        } catch (_) {}

        setTimeout(() => {
          try { child.kill('SIGTERM'); } catch (_) {}
          resolve(stdout);
        }, 800);
      }, bounded * 1000);

      child.on('close', () => {
        clearTimeout(stopTimer);
        resolve(stdout);
      });
    });

    const parsed = parseDeviceList(rawOutput);
    const devices = await this._enrichDevices(parsed);
    seLogger.info(`[BT Collector] scan found ${devices.length} devices`);
    return { devices, scanDurationSec: bounded };
  }

  /**
   * List all known (paired + previously seen) devices with full info.
   */
  async listDevices() {
    seLogger.debug('[BT Collector] listDevices');
    const output = await runBluetoothctl(['devices']);
    const parsed = parseDeviceList(output);
    return this._enrichDevices(parsed);
  }

  /**
   * List only paired devices with full info.
   * Uses `bluetoothctl devices Paired` (BlueZ 5.65+), falling back to `paired-devices` for older BlueZ.
   */
  async listPairedDevices() {
    seLogger.debug('[BT Collector] listPairedDevices');
    let output = await runBluetoothctl(['devices', 'Paired']);
    if (/Invalid command/i.test(output)) {
      output = await runBluetoothctl(['paired-devices']);
    }
    const parsed = parseDeviceList(output);
    const enriched = await this._enrichDevices(parsed);
    return enriched.map((d) => ({ ...d, paired: true }));
  }

  /**
   * Get detailed info for a single device.
   */
  async getDeviceInfo(mac) {
    const safeMac = validateMac(mac);
    seLogger.debug('[BT Collector] getDeviceInfo', { mac: safeMac });
    const output = await runBluetoothctl(['info', safeMac]);
    if (!output || !output.includes('Device')) {
      const err = new Error(`Bluetooth device ${safeMac} not found`);
      err.code = 'BT_DEVICE_NOT_FOUND';
      throw err;
    }
    return parseDeviceInfo(safeMac, output);
  }

  /**
   * Connect to a paired device by MAC.
   */
  async connectDevice(mac) {
    const safeMac = validateMac(mac);
    seLogger.info('[BT Collector] connectDevice', { mac: safeMac });
    try {
      const output = await runBluetoothctl(['connect', safeMac], 12000);
      const success = /Connection successful/i.test(output) || /Connected:\s*yes/i.test(output);
      if (!success && /Failed/i.test(output)) {
        if (/br-connection-profile-unavailable|Protocol not available/i.test(output)) {
          return {
            success: true,
            mac: safeMac,
            message:
              'Device is online and paired. Ready for file transfers (connections are managed on-demand).',
          };
        }
        if (/Page Timeout|Host is down/i.test(output)) {
          return {
            success: false,
            mac: safeMac,
            error: 'Device is out of range or Bluetooth is turned off on the target device.',
          };
        }
        return {
          success: false,
          mac: safeMac,
          error: 'Connection failed. Make sure the device is powered on, in range, and paired.',
        };
      }
      return { success: true, mac: safeMac, message: 'Connected successfully.' };
    } catch (err) {
      return { success: false, mac: safeMac, error: err.message };
    }
  }

  /**
   * Disconnect a connected device by MAC.
   */
  async disconnectDevice(mac) {
    const safeMac = validateMac(mac);
    seLogger.info('[BT Collector] disconnectDevice', { mac: safeMac });
    try {
      await runBluetoothctl(['disconnect', safeMac], 8000);
      return { success: true, mac: safeMac };
    } catch (err) {
      return { success: false, mac: safeMac, error: err.message };
    }
  }

  /**
   * Pair with a nearby device by MAC using an interactive bluetoothctl agent
   * so SSP passkey confirmation prompts are handled automatically.
   */
  async pairDevice(mac) {
    const safeMac = validateMac(mac);
    if (process.platform !== 'linux') {
      return { success: false, mac: safeMac, error: 'Bluetooth adapter not available on this host OS' };
    }

    seLogger.info('[BT Collector] pairDevice (with agent)', { mac: safeMac });

    return new Promise((resolve) => {
      let stdout = '';
      let settled = false;
      let pairingStarted = false;

      const child = spawn('bluetoothctl', [], {
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { child.stdin.write('exit\n'); } catch (_) {}
        setTimeout(() => { try { child.kill('SIGTERM'); } catch (_) {} }, 200);
        resolve(result);
      };

      const startPairingSequence = () => {
        if (pairingStarted || settled) return;
        pairingStarted = true;
        try {
          child.stdin.write('power on\n');
          setTimeout(() => { if (!settled) try { child.stdin.write('pairable on\n'); } catch (_) {} }, 250);
          setTimeout(() => { if (!settled) try { child.stdin.write('agent DisplayYesNo\n'); } catch (_) {} }, 500);
          setTimeout(() => { if (!settled) try { child.stdin.write('default-agent\n'); } catch (_) {} }, 800);
          setTimeout(() => { if (!settled) try { child.stdin.write(`pair ${safeMac}\n`); } catch (_) {} }, 1100);
        } catch (err) {
          finish({ success: false, mac: safeMac, error: err.message });
        }
      };

      const timer = setTimeout(() => {
        finish({ success: false, mac: safeMac, error: 'Pairing timed out. Ensure the target device is in pairing mode.' });
      }, 25000);

      const pairingSucceeded = () => /Pairing successful|Already Paired/i.test(stdout);
      const handlePairingExit = (error) => {
        finish(pairingSucceeded()
          ? { success: true, mac: safeMac }
          : { success: false, mac: safeMac, error });
      };

      child.stdin.on('error', (err) => handlePairingExit(err.message));
      child.on('close', () => handlePairingExit('Bluetooth pairing process closed before reporting a result.'));

      child.stdout.on('data', (chunk) => {
        if (settled) return;
        const clean = chunk.toString().replace(/\x1B\[[0-9;]*[A-Za-z]/g, '');
        stdout += clean;

        if (!pairingStarted && (clean.includes('Agent registered') || clean.includes('[bluetoothctl]>'))) {
          setTimeout(startPairingSequence, 250);
        }

        // Auto-confirm SSP passkey confirmation or service authorization prompts
        if (/Confirm passkey.*\(yes\/no\)/i.test(clean) || /Authorize service.*\(yes\/no\)/i.test(clean) || /\(yes\/no\):/i.test(clean)) {
          try { child.stdin.write('yes\n'); } catch (_) {}
        }

        if (/Device\s+[0-9A-F:]+\s+not available/i.test(stdout)) {
          finish({
            success: false,
            mac: safeMac,
            error: 'Device not found in Bluetooth cache. Run "Scan for Devices" first and keep the device in pairing mode.',
          });
        } else if (pairingSucceeded()) {
          try { child.stdin.write(`trust ${safeMac}\n`); } catch (_) {}
          setTimeout(() => finish({ success: true, mac: safeMac }), 500);
        } else if (/Failed to pair/i.test(stdout) || /Authentication Failed/i.test(stdout) || /AuthenticationCanceled/i.test(stdout) || /AuthenticationTimeout/i.test(stdout)) {
          finish({ success: false, mac: safeMac, error: 'Pairing failed or was rejected by the remote device.' });
        }
      });

      child.stderr.on('data', () => {});

      child.on('error', (err) => {
        finish({ success: false, mac: safeMac, error: err.message });
      });

      // Fallback in case initial prompt wasn't detected
      setTimeout(startPairingSequence, 800);
    });
  }

  /**
   * Remove (unpair) a device by MAC.
   */
  async unpairDevice(mac) {
    const safeMac = validateMac(mac);
    seLogger.info('[BT Collector] unpairDevice', { mac: safeMac });
    try {
      await runBluetoothctl(['remove', safeMac]);
      return { success: true, mac: safeMac };
    } catch (err) {
      return { success: false, mac: safeMac, error: err.message };
    }
  }

  /**
   * Trust a paired device by MAC.
   */
  async trustDevice(mac) {
    const safeMac = validateMac(mac);
    seLogger.info('[BT Collector] trustDevice', { mac: safeMac });
    try {
      await runBluetoothctl(['trust', safeMac]);
      return { success: true, mac: safeMac };
    } catch (err) {
      return { success: false, mac: safeMac, error: err.message };
    }
  }

  /**
   * Send a file to a Bluetooth device via OBEX Object Push (obexctl).
   * Requires `bluez-obexd` / `obexctl` on Linux.
   * @param {string} mac
   * @param {string} filePath - Absolute path to file on the Pi
   */
  async sendFile(mac, filePath, options = {}) {
    const safeMac = validateMac(mac);
    if (!filePath || typeof filePath !== 'string' || /[\0\r\n]/.test(filePath)) {
      return { success: false, mac: safeMac, error: 'Invalid file path' };
    }

    let safeTarget;
    if (options && options.trustedRunArtifact) {
      try {
        const resolved = path.resolve(filePath);
        const lstat = fs.lstatSync(resolved);
        if (lstat.isSymbolicLink() || !lstat.isFile()) {
          return { success: false, mac: safeMac, error: 'Target artifact must be a regular file' };
        }
        safeTarget = { path: fs.realpathSync(resolved), size: lstat.size };
      } catch (err) {
        return { success: false, mac: safeMac, error: err.message };
      }
    } else {
      try {
        safeTarget = fileManager.validateAccessibleFile(filePath);
      } catch (err) {
        if (err.statusCode === 403) {
          throw err;
        }
        return { success: false, mac: safeMac, error: err.message };
      }
    }

    if (!safeTarget.size || safeTarget.size <= 0) {
      return {
        success: false,
        mac: safeMac,
        error: 'Cannot send an empty (0-byte) file over Bluetooth OBEX. Check that the source file is non-empty.',
      };
    }

    if (process.platform !== 'linux') {
      return { success: false, mac: safeMac, error: 'Bluetooth OBEX transfer is only supported on Linux hosts' };
    }

    const safeFilePath = safeTarget.path;
    const fileSize = safeTarget.size;

    seLogger.info('[BT Collector] sendFile via OBEX', { mac: safeMac, fileName: path.basename(safeFilePath), size: fileSize });

    // Ensure obex user service is active
    try {
      const { execSync } = require('child_process');
      execSync('systemctl --user start obex 2>/dev/null || true');
    } catch (_) {}

    // Ensure DBUS_SESSION_BUS_ADDRESS & XDG_RUNTIME_DIR are available for OBEX D-Bus / obexctl
    const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
    const defaultBus = `unix:path=/run/user/${uid}/bus`;
    const defaultXdg = `/run/user/${uid}`;
    const env = {
      ...process.env,
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || defaultXdg,
      DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || defaultBus,
    };

    const senderScript = path.join(__dirname, 'obex_send.py');
    if (fs.existsSync(senderScript)) {
      const dbusResult = await this._sendFileViaDbus(senderScript, safeMac, safeFilePath, env);
      if (dbusResult && dbusResult.code !== 'DBUS_UNAVAILABLE') {
        return dbusResult;
      }
      if (dbusResult && dbusResult.code === 'DBUS_UNAVAILABLE') {
        seLogger.warn(`[BT Collector] D-Bus OBEX sender unavailable (${dbusResult.error}); falling back to obexctl`);
      }
    }

    return this._sendFileViaObexctl(safeMac, safeFilePath, fileSize, env);
  }

  _sendFileViaDbus(senderScript, safeMac, safeFilePath, env) {
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;

      const child = spawn('python3', [senderScript, safeMac, safeFilePath, '60'], {
        shell: false,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch (_) {}
        finish({
          success: false,
          mac: safeMac,
          error: 'File transfer timed out (60s). Ensure the target device accepted the incoming file prompt.',
        });
      }, 65000);

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
      });

      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });

      child.on('error', (err) => {
        finish({
          success: false,
          mac: safeMac,
          code: 'DBUS_UNAVAILABLE',
          error: err.message,
        });
      });

      child.on('close', () => {
        const lines = stdout.trim().split('\n').filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i--) {
          try {
            const parsed = JSON.parse(lines[i]);
            if (typeof parsed.success === 'boolean') {
              if (parsed.detail) {
                seLogger.debug(`[BT Collector] obex_send detail: ${parsed.detail}`);
              }
              return finish(parsed);
            }
          } catch (_) {}
        }
        finish({
          success: false,
          mac: safeMac,
          code: 'DBUS_UNAVAILABLE',
          error: stderr.trim() || 'OBEX D-Bus sender exited without output',
        });
      });
    });
  }

  _sendFileViaObexctl(safeMac, safeFilePath, fileSize, env) {
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      let connectSent = false;
      let fileSent = false;

      const child = spawn('obexctl', [], {
        shell: false,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      if (child.stdin) {
        child.stdin.on('error', () => {});
      }

      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { child.stdin.write('disconnect\nquit\n'); } catch (_) {}
        setTimeout(() => { try { child.kill('SIGTERM'); } catch (_) {} }, 300);
        resolve(result);
      };

      const timer = setTimeout(() => {
        finish({
          success: false,
          mac: safeMac,
          error: 'File transfer timed out (60s). Ensure the target device accepted the incoming file prompt.',
        });
      }, 60000);

      const sendConnectCommand = () => {
        if (connectSent || settled) return;
        connectSent = true;
        try {
          child.stdin.write(`connect ${safeMac} opp\n`);
        } catch (err) {
          finish({ success: false, mac: safeMac, error: err.message });
        }
      };

      child.stdout.on('data', (chunk) => {
        const text = chunk.toString().replace(/\x1B\[[0-9;]*[A-Za-z]/g, '');
        stdout += text;

        // Step 1: Wait for obexctl prompt before sending connect
        if (!connectSent && (text.includes('[NEW] Client') || text.includes('[obex]#'))) {
          setTimeout(sendConnectCommand, 200);
        }

        // Step 2: Once connected or session active, send the file
        if (connectSent && !fileSent && (text.includes('Connection successful') || text.includes('session'))) {
          fileSent = true;
          setTimeout(() => {
            if (!settled) {
              try {
                child.stdin.write(`send "${safeFilePath.replace(/"/g, '\\"')}"\n`);
              } catch (_) {}
            }
          }, 300);
        }

        // Transfer completed successfully
        if (/Status:\s*complete/i.test(stdout)) {
          finish({
            success: true,
            mac: safeMac,
            fileName: path.basename(safeFilePath),
            bytesTransferred: fileSize,
          });
        }
        // Specific error messages for clear user guidance
        else if (
          /Unable to find service record/i.test(stdout) ||
          (!fileSent && /Failed to connect/i.test(stdout))
        ) {
          finish({
            success: false,
            mac: safeMac,
            error:
              'Target device is not accepting Bluetooth File Transfers (OBEX Object Push service unavailable). On Windows PCs, open Bluetooth -> "Receive a file" first. On Android phones, ensure Bluetooth is active and screen unlocked.',
          });
        } else if (/Host is down|Page Timeout/i.test(stdout)) {
          finish({
            success: false,
            mac: safeMac,
            error: 'Target device is out of range or Bluetooth is turned off.',
          });
        } else if (
          /Failed to connect/i.test(stdout) ||
          /org\.bluez\.obex\.Error/i.test(stdout) ||
          /Status:\s*error/i.test(stdout)
        ) {
          finish({
            success: false,
            mac: safeMac,
            error: 'OBEX transfer failed or was rejected by the receiving device.',
          });
        }
      });

      child.stderr.on('data', (d) => { stderr += d.toString(); });

      child.on('error', (err) => {
        if (err.code === 'ENOENT') {
          finish({ success: false, mac: safeMac, error: 'obexctl not found. Install bluez-obexd on Raspberry Pi.' });
        } else {
          finish({ success: false, mac: safeMac, error: err.message });
        }
      });

      // Fallback: trigger connect command after 800ms if prompt wasn't matched
      setTimeout(sendConnectCommand, 800);
    });
  }

  getTransfers(limit = 50) {
    if (this._transferStore && typeof this._transferStore.listTransfers === 'function') {
      return this._transferStore.listTransfers(limit);
    }
    return [];
  }

  /**
   * List files received into the Pi's configured Bluetooth inbox and legacy Downloads folder.
   */
  getReceivedFiles() {
    const inboxDir = path.resolve(serverConfig.runs.inboxDir);
    const dirs = Array.from(new Set([
      inboxDir,
      path.join(os.homedir(), 'bluetooth-inbox'),
      path.join(os.homedir(), 'Downloads'),
      path.join(os.homedir(), '.cache', 'obexd'),
    ]));

    const transfers =
      this._transferStore && typeof this._transferStore.listTransfers === 'function'
        ? this._transferStore.listTransfers(100)
        : [];
    const transferByPath = new Map();
    for (const tr of transfers) {
      if (tr.filePath && !transferByPath.has(path.resolve(tr.filePath))) {
        transferByPath.set(path.resolve(tr.filePath), tr);
      }
    }

    const files = [];
    const seenPaths = new Set();
    const realConfiguredInbox = fs.existsSync(inboxDir) ? fs.realpathSync(inboxDir) : inboxDir;

    for (const dir of dirs) {
      try {
        if (!fs.existsSync(dir)) continue;
        const realDir = fs.realpathSync(dir);
        const isConfiguredInbox = realDir === realConfiguredInbox;

        for (const name of fs.readdirSync(realDir)) {
          const full = path.join(realDir, name);
          let lstat;
          try {
            lstat = fs.lstatSync(full);
          } catch (_) {
            continue;
          }
          if (lstat.isSymbolicLink()) continue;
          if (!lstat.isFile()) continue;

          const resolvedFull = fs.realpathSync(full);
          if (seenPaths.has(resolvedFull)) continue;
          seenPaths.add(resolvedFull);

          const ext = path.extname(name).toLowerCase();
          const isSupportedScript = SUPPORTED_SCRIPT_EXTENSIONS.has(ext);
          const matchedTransfer = transferByPath.get(resolvedFull) || null;
          const transferStatus = matchedTransfer ? matchedTransfer.status : null;
          if (lstat.size === 0 && matchedTransfer && transferStatus !== 'completed') {
            continue;
          }
          const eligibleForRun =
            isConfiguredInbox &&
            isSupportedScript &&
            (!transferStatus || transferStatus === 'completed');

          files.push({
            name,
            path: resolvedFull,
            size: lstat.size,
            modifiedAt: lstat.mtime.toISOString(),
            inConfiguredInbox: isConfiguredInbox,
            isSupportedScript,
            eligibleForRun,
            transferId: matchedTransfer ? matchedTransfer.id : null,
            transferStatus,
            deviceMac: matchedTransfer ? matchedTransfer.deviceMac : null,
            deviceName: matchedTransfer ? matchedTransfer.deviceName : null,
          });
        }
      } catch (_) {}
    }

    // Ensure completed transfers inside configured inbox are included even if directory scan missed them
    for (const tr of transfers) {
      if (tr.status !== 'completed' || !tr.filePath) continue;
      try {
        const lstat = fs.lstatSync(tr.filePath);
        if (lstat.isSymbolicLink() || !lstat.isFile()) continue;
        const resolvedFull = fs.realpathSync(tr.filePath);
        if (seenPaths.has(resolvedFull)) continue;
        const isConfiguredInbox =
          resolvedFull.startsWith(realConfiguredInbox + path.sep) ||
          path.dirname(resolvedFull) === realConfiguredInbox;
        if (!isConfiguredInbox) continue;
        seenPaths.add(resolvedFull);
        const isSupportedScript = SUPPORTED_SCRIPT_EXTENSIONS.has(path.extname(tr.name).toLowerCase());
        files.push({
          name: tr.name,
          path: resolvedFull,
          size: lstat.size,
          modifiedAt: lstat.mtime.toISOString(),
          inConfiguredInbox: true,
          isSupportedScript,
          eligibleForRun: isSupportedScript,
          transferId: tr.id,
          transferStatus: tr.status,
          deviceMac: tr.deviceMac || null,
          deviceName: tr.deviceName || null,
        });
      } catch (_) {}
    }

    return files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)).slice(0, 50);
  }

  /**
   * Browse files and directories on the Raspberry Pi for selection in Bluetooth transfer.
   * Differentiates files from folders so only valid files can be selected and transferred.
   * @param {string} [targetDir] - Directory path to browse (defaults to user homedir)
   */
  async browseFiles(targetDir) {
    return fileManager.browseFiles(targetDir);
  }
}

module.exports = new BluetoothCollector();
