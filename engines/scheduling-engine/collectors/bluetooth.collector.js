/**
 * Bluetooth Collector (SE)
 * Wraps BlueZ bluetoothctl CLI for Bluetooth adapter and device operations.
 * Raspberry Pi Task Manager — Scheduling Engine
 *
 * Security model:
 *  - MAC addresses are strictly validated before any spawn call.
 *  - Commands are always passed as array arguments to child_process.spawn (never shell-interpolated).
 *  - Shell option is always false.
 *  - 5-second default timeout on all single-command operations.
 *  - 30-second max on scan (bounded by caller).
 */

const { spawn } = require('child_process');
const { seLogger } = require('../../../shared/logger/engineLogger');

const MAC_REGEX = /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/;
const DEFAULT_TIMEOUT_MS = 5000;

/**
 * Validate a Bluetooth MAC address string.
 * Throws if invalid — prevents any shell-level injection.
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
 * Run a bluetoothctl command and capture its stdout.
 * @param {string[]} args - Array of arguments passed to bluetoothctl.
 * @param {number} timeoutMs
 * @returns {Promise<string>} stdout text
 */
function runBluetoothctl(args, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    // Check platform — graceful degradation on non-Linux
    if (process.platform !== 'linux') {
      return reject(Object.assign(new Error('Bluetooth adapter not available on this host OS'), { code: 'BT_NOT_AVAILABLE' }));
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const child = spawn('bluetoothctl', args, {
      shell: false,         // Never use shell: true
      timeout: 0,           // We handle timeout manually
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      reject(Object.assign(new Error('bluetoothctl command timed out'), { code: 'BT_TIMEOUT' }));
    }, timeoutMs);

    child.stdout.on('data', (data) => { stdout += data.toString(); });
    child.stderr.on('data', (data) => { stderr += data.toString(); });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return;
      resolve(stdout);
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      if (err.code === 'ENOENT') {
        reject(Object.assign(new Error('bluetoothctl not found. Install bluez: sudo apt install bluez'), { code: 'BT_NOT_AVAILABLE' }));
      } else {
        reject(Object.assign(err, { code: 'BT_SPAWN_ERROR' }));
      }
    });
  });
}

/**
 * Run a bluetoothctl interactive session that sends input and waits for output.
 * Used for operations like scan that require interactive control.
 * @param {string[]} commands - Lines to send to bluetoothctl stdin
 * @param {number} timeoutMs
 * @returns {Promise<string>}
 */
function runBluetoothctlInteractive(commands, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'linux') {
      return reject(Object.assign(new Error('Bluetooth adapter not available on this host OS'), { code: 'BT_NOT_AVAILABLE' }));
    }

    let stdout = '';
    let timedOut = false;

    const child = spawn('bluetoothctl', [], {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      // Send exit before killing to get final device list
      try { child.stdin.write('devices\nexit\n'); } catch (_) {}
      setTimeout(() => {
        child.kill('SIGTERM');
        resolve(stdout); // Resolve with what we have
      }, 500);
    }, timeoutMs);

    child.stdout.on('data', (data) => { stdout += data.toString(); });
    child.stderr.on('data', () => {});

    // Send all commands
    commands.forEach((cmd) => {
      try { child.stdin.write(cmd + '\n'); } catch (_) {}
    });

    child.on('close', () => {
      clearTimeout(timer);
      if (!timedOut) resolve(stdout);
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      if (err.code === 'ENOENT') {
        reject(Object.assign(new Error('bluetoothctl not found. Install bluez: sudo apt install bluez'), { code: 'BT_NOT_AVAILABLE' }));
      } else {
        reject(Object.assign(err, { code: 'BT_SPAWN_ERROR' }));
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
  const devices = [];
  const lines = output.split('\n');
  for (const line of lines) {
    const match = line.match(/Device\s+([0-9A-F:]{17})\s+(.*)/i);
    if (match) {
      devices.push({
        mac:       match[1].toUpperCase(),
        name:      match[2].trim() || 'Unknown Device',
        connected: false,
        paired:    false,
        trusted:   false,
      });
    }
  }
  return devices;
}

/**
 * Parse `bluetoothctl info <MAC>` output into a device detail object.
 */
function parseDeviceInfo(mac, output) {
  const nameMatch      = output.match(/Name:\s*(.+)/i);
  const aliasMatch     = output.match(/Alias:\s*(.+)/i);
  const classMatch     = output.match(/Class:\s*(.+)/i);
  const iconMatch      = output.match(/Icon:\s*(.+)/i);
  const rssiMatch      = output.match(/RSSI:\s*(-?\d+)/i);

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
  /**
   * Get Bluetooth adapter powered/discoverable state.
   */
  async getPoweredState() {
    seLogger.debug('[BT Collector] getPoweredState');
    try {
      const output = await runBluetoothctl(['show']);
      return parseAdapterShow(output);
    } catch (err) {
      seLogger.warn('[BT Collector] getPoweredState failed', { error: err.message });
      throw err;
    }
  }

  /**
   * Scan for nearby Bluetooth devices for the given duration.
   * @param {number} durationSec - Scan duration 5–30 seconds
   */
  async scanDevices(durationSec = 10) {
    const bounded = Math.max(5, Math.min(30, durationSec));
    seLogger.info(`[BT Collector] scanDevices for ${bounded}s`);

    // Interactive session: start scan, wait, stop scan, list
    const output = await runBluetoothctlInteractive(
      ['scan on', 'devices', 'scan off', 'exit'],
      (bounded * 1000) + 1500   // extra 1.5s for cleanup
    );

    const devices = parseDeviceList(output);
    seLogger.info(`[BT Collector] scan found ${devices.length} devices`);
    return { devices, scanDurationSec: bounded };
  }

  /**
   * List all known (paired + previously seen) devices.
   */
  async listDevices() {
    seLogger.debug('[BT Collector] listDevices');
    const output = await runBluetoothctl(['devices']);
    return parseDeviceList(output);
  }

  /**
   * List only paired devices.
   */
  async listPairedDevices() {
    seLogger.debug('[BT Collector] listPairedDevices');
    const output = await runBluetoothctl(['paired-devices']);
    const devices = parseDeviceList(output);
    return devices.map((d) => ({ ...d, paired: true }));
  }

  /**
   * Get detailed info for a single device.
   * @param {string} mac
   */
  async getDeviceInfo(mac) {
    const safeMac = validateMac(mac);
    seLogger.debug('[BT Collector] getDeviceInfo', { mac: safeMac });
    const output = await runBluetoothctl(['info', safeMac]);
    if (!output || output.includes('Device') === false) {
      const err = new Error(`Bluetooth device ${safeMac} not found`);
      err.code = 'BT_DEVICE_NOT_FOUND';
      throw err;
    }
    return parseDeviceInfo(safeMac, output);
  }

  /**
   * Connect to a paired device by MAC.
   * @param {string} mac
   */
  async connectDevice(mac) {
    const safeMac = validateMac(mac);
    seLogger.info('[BT Collector] connectDevice', { mac: safeMac });
    try {
      const output = await runBluetoothctl(['connect', safeMac], 8000);
      const success = /Connection successful/i.test(output) || /Connected: yes/i.test(output);
      if (!success && /Failed/i.test(output)) {
        return { success: false, mac: safeMac, error: 'Connection failed. Device may be out of range or not paired.' };
      }
      return { success: true, mac: safeMac };
    } catch (err) {
      return { success: false, mac: safeMac, error: err.message };
    }
  }

  /**
   * Disconnect a connected device by MAC.
   * @param {string} mac
   */
  async disconnectDevice(mac) {
    const safeMac = validateMac(mac);
    seLogger.info('[BT Collector] disconnectDevice', { mac: safeMac });
    try {
      const output = await runBluetoothctl(['disconnect', safeMac], 8000);
      const success = /Successful disconnected/i.test(output) || /was not connected/i.test(output);
      return { success: true, mac: safeMac };
    } catch (err) {
      return { success: false, mac: safeMac, error: err.message };
    }
  }

  /**
   * Pair with a nearby device by MAC.
   * @param {string} mac
   */
  async pairDevice(mac) {
    const safeMac = validateMac(mac);
    seLogger.info('[BT Collector] pairDevice', { mac: safeMac });
    try {
      const output = await runBluetoothctl(['pair', safeMac], 15000);
      const success = /Pairing successful/i.test(output) || /Already Paired/i.test(output);
      if (!success && /Failed/i.test(output)) {
        return { success: false, mac: safeMac, error: 'Pairing failed. Device may need to be in pairing mode.' };
      }
      return { success: true, mac: safeMac };
    } catch (err) {
      return { success: false, mac: safeMac, error: err.message };
    }
  }

  /**
   * Remove (unpair) a device by MAC.
   * @param {string} mac
   */
  async unpairDevice(mac) {
    const safeMac = validateMac(mac);
    seLogger.info('[BT Collector] unpairDevice', { mac: safeMac });
    try {
      const output = await runBluetoothctl(['remove', safeMac]);
      const success = /Device has been removed/i.test(output) || !output.includes('not available');
      return { success: true, mac: safeMac };
    } catch (err) {
      return { success: false, mac: safeMac, error: err.message };
    }
  }

  /**
   * Trust a paired device by MAC (auto-connect on discovery).
   * @param {string} mac
   */
  async trustDevice(mac) {
    const safeMac = validateMac(mac);
    seLogger.info('[BT Collector] trustDevice', { mac: safeMac });
    try {
      const output = await runBluetoothctl(['trust', safeMac]);
      const success = /Changing .* trust succeeded/i.test(output) || /trust/i.test(output);
      return { success: true, mac: safeMac };
    } catch (err) {
      return { success: false, mac: safeMac, error: err.message };
    }
  }
}

module.exports = new BluetoothCollector();
