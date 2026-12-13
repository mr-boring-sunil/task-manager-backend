/**
 * Bluetooth Manager (SE)
 * Coordinates bluetooth.collector with scan-lock concurrency protection.
 * Raspberry Pi Task Manager — Scheduling Engine
 *
 * Multi-user safety: Only one scan may run at a time across all users.
 * Concurrent `scanDevices` calls will receive a 409-equivalent AppError.
 */

const bluetoothCollector = require('../collectors/bluetooth.collector');
const fileManager = require('./file.manager');
const { seLogger } = require('../../../shared/logger/engineLogger');

class BluetoothManager {
  constructor() {
    this._scanActive = false;
  }

  /**
   * Get Bluetooth adapter state.
   */
  async getPoweredState() {
    return bluetoothCollector.getPoweredState();
  }

  /**
   * Trigger a device scan. Rejects if a scan is already in progress.
   * @param {number} durationSec
   */
  async scanDevices(durationSec = 10) {
    if (this._scanActive) {
      const err = new Error('A Bluetooth scan is already in progress. Please wait for it to complete.');
      err.code = 'BT_SCAN_IN_PROGRESS';
      err.statusCode = 409;
      throw err;
    }

    this._scanActive = true;
    seLogger.info(`[BT Manager] Starting scan (${durationSec}s)`);

    try {
      const result = await bluetoothCollector.scanDevices(durationSec);
      // Deduplicate by MAC
      const seen = new Set();
      result.devices = result.devices.filter((d) => {
        if (seen.has(d.mac)) return false;
        seen.add(d.mac);
        return true;
      });
      return result;
    } finally {
      this._scanActive = false;
      seLogger.info('[BT Manager] Scan complete, lock released');
    }
  }

  /**
   * Check if a scan is currently active.
   */
  isScanActive() {
    return this._scanActive;
  }

  /**
   * List all known devices (paired + previously discovered).
   */
  async listDevices() {
    return bluetoothCollector.listDevices();
  }

  /**
   * List paired devices only.
   */
  async listPairedDevices() {
    return bluetoothCollector.listPairedDevices();
  }

  /**
   * Get detailed device info by MAC.
   * @param {string} mac
   */
  async getDeviceInfo(mac) {
    return bluetoothCollector.getDeviceInfo(mac);
  }

  /**
   * Connect to a device.
   * @param {string} mac
   */
  async connectDevice(mac) {
    return bluetoothCollector.connectDevice(mac);
  }

  /**
   * Disconnect from a device.
   * @param {string} mac
   */
  async disconnectDevice(mac) {
    return bluetoothCollector.disconnectDevice(mac);
  }

  /**
   * Pair with a device.
   * @param {string} mac
   */
  async pairDevice(mac) {
    return bluetoothCollector.pairDevice(mac);
  }

  /**
   * Remove (unpair) a device.
   * @param {string} mac
   */
  async unpairDevice(mac) {
    return bluetoothCollector.unpairDevice(mac);
  }

  /**
   * Trust a device.
   * @param {string} mac
   */
  async trustDevice(mac) {
    return bluetoothCollector.trustDevice(mac);
  }

  /**
   * Toggle adapter discoverable mode.
   * @param {boolean} enabled
   */
  async setDiscoverable(enabled) {
    return bluetoothCollector.setDiscoverable(enabled);
  }

  /**
   * Send a file to a Bluetooth device via OBEX.
   * @param {string} mac
   * @param {string} filePath
   */
  async sendFile(mac, filePath, options = {}) {
    return bluetoothCollector.sendFile(mac, filePath, options);
  }

  /**
   * List files received on the Raspberry Pi.
   */
  getReceivedFiles() {
    return bluetoothCollector.getReceivedFiles();
  }

  getTransfers(limit = 50) {
    return bluetoothCollector.getTransfers(limit);
  }

  /**
   * Get pending incoming file transfer authorization requests.
   */
  getPendingTransfers() {
    return bluetoothCollector.getPendingTransfers();
  }

  /**
   * Accept an incoming file transfer request.
   * @param {string} id
   */
  acceptTransfer(id) {
    return bluetoothCollector.acceptTransfer(id);
  }

  /**
   * Reject an incoming file transfer request.
   * @param {string} id
   */
  rejectTransfer(id) {
    return bluetoothCollector.rejectTransfer(id);
  }

  /**
   * Get current auto-accept setting.
   */
  getAutoAccept() {
    return bluetoothCollector.getAutoAccept();
  }

  /**
   * Set auto-accept setting.
   * @param {boolean} enabled
   */
  setAutoAccept(enabled) {
    return bluetoothCollector.setAutoAccept(enabled);
  }

  /**
   * Browse files and directories on Raspberry Pi for file selection.
   * @param {string} [targetDir]
   */
  async browseFiles(targetDir) {
    return fileManager.browseFiles(targetDir);
  }
}

module.exports = new BluetoothManager();
