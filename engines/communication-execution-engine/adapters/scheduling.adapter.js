/**
 * Scheduling Engine Adapter (CEE -> SE)
 * Inter-engine communication adapter calling SE with mandatory interaction logging.
 * Raspberry Pi Task Manager — Communication & Execution Engine
 */

const interactionLogger = require('../../../shared/logger/interactionLogger');
const defaultSe = require('../../scheduling-engine');

class SchedulingAdapter {
  constructor(seInstance = defaultSe) {
    this.se = seInstance;
  }

  setEngine(seInstance) {
    this.se = seInstance;
  }

  async listProcesses(options = {}, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'listProcesses', async () => {
      return this.se.listProcesses(options);
    }, requestId);
  }

  async getActiveUsers(requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'getActiveUsers', async () => {
      return this.se.getActiveUsers();
    }, requestId);
  }

  async getProcess(pid, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'getProcess', async () => {
      return this.se.getProcess(pid);
    }, requestId);
  }

  async createProcess(options, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'createProcess', async () => {
      return this.se.createProcess(options);
    }, requestId);
  }

  async terminateProcess(pid, options, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'terminateProcess', async () => {
      return this.se.terminateProcess(pid, options);
    }, requestId);
  }

  async pauseProcess(pid, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'pauseProcess', async () => {
      return this.se.pauseProcess(pid);
    }, requestId);
  }

  async resumeProcess(pid, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'resumeProcess', async () => {
      return this.se.resumeProcess(pid);
    }, requestId);
  }

  async changePriority(pid, priority, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'changePriority', async () => {
      return this.se.changePriority(pid, priority);
    }, requestId);
  }

  async getSystemMetrics(requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'getSystemMetrics', async () => {
      return this.se.getSystemMetrics();
    }, requestId);
  }

  async getMetricsHistory(windowSeconds = 60, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'getMetricsHistory', async () => {
      return this.se.getMetricsHistory(windowSeconds);
    }, requestId);
  }

  async getCpuMetrics(requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'getCpuMetrics', async () => {
      return this.se.getCpuMetrics();
    }, requestId);
  }

  async getMemoryMetrics(requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'getMemoryMetrics', async () => {
      return this.se.getMemoryMetrics();
    }, requestId);
  }

  async getDiskMetrics(requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'getDiskMetrics', async () => {
      return this.se.getDiskMetrics();
    }, requestId);
  }

  async getNetworkMetrics(requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'getNetworkMetrics', async () => {
      return this.se.getNetworkMetrics();
    }, requestId);
  }

  async getTemperatureMetrics(requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'getTemperatureMetrics', async () => {
      return this.se.getTemperatureMetrics();
    }, requestId);
  }

  // ─── Bluetooth pass-throughs ─────────────────────────────────────────────────

  async getBluetoothState(requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'getBluetoothState', async () => {
      return this.se.getBluetoothState();
    }, requestId);
  }

  async scanBluetoothDevices(durationSec, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'scanBluetoothDevices', async () => {
      return this.se.scanBluetoothDevices(durationSec);
    }, requestId);
  }

  async listBluetoothDevices(requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'listBluetoothDevices', async () => {
      return this.se.listBluetoothDevices();
    }, requestId);
  }

  async listPairedBluetoothDevices(requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'listPairedBluetoothDevices', async () => {
      return this.se.listPairedBluetoothDevices();
    }, requestId);
  }

  async getBluetoothDeviceInfo(mac, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'getBluetoothDeviceInfo', async () => {
      return this.se.getBluetoothDeviceInfo(mac);
    }, requestId);
  }

  async connectBluetoothDevice(mac, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'connectBluetoothDevice', async () => {
      return this.se.connectBluetoothDevice(mac);
    }, requestId);
  }

  async disconnectBluetoothDevice(mac, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'disconnectBluetoothDevice', async () => {
      return this.se.disconnectBluetoothDevice(mac);
    }, requestId);
  }

  async pairBluetoothDevice(mac, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'pairBluetoothDevice', async () => {
      return this.se.pairBluetoothDevice(mac);
    }, requestId);
  }

  async unpairBluetoothDevice(mac, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'unpairBluetoothDevice', async () => {
      return this.se.unpairBluetoothDevice(mac);
    }, requestId);
  }

  async trustBluetoothDevice(mac, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'trustBluetoothDevice', async () => {
      return this.se.trustBluetoothDevice(mac);
    }, requestId);
  }

  async setBluetoothDiscoverable(enabled, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'setBluetoothDiscoverable', async () => {
      return this.se.setBluetoothDiscoverable(enabled);
    }, requestId);
  }

  async sendBluetoothFile(mac, filePath, requestId = null, options) {
    return interactionLogger.execute('CEE', 'SE', 'sendBluetoothFile', async () => {
      return this.se.sendBluetoothFile(mac, filePath, options);
    }, requestId);
  }

  async getBluetoothReceivedFiles(requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'getBluetoothReceivedFiles', async () => {
      return this.se.getBluetoothReceivedFiles();
    }, requestId);
  }

  getBluetoothTransfers(limit = 50) {
    return typeof this.se.getBluetoothTransfers === 'function' ? this.se.getBluetoothTransfers(limit) : [];
  }

  getPendingBluetoothTransfers(requestId = null) {
    return this.se.getPendingBluetoothTransfers();
  }

  async acceptBluetoothTransfer(id, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'acceptBluetoothTransfer', async () => {
      return this.se.acceptBluetoothTransfer(id);
    }, requestId);
  }

  async rejectBluetoothTransfer(id, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'rejectBluetoothTransfer', async () => {
      return this.se.rejectBluetoothTransfer(id);
    }, requestId);
  }

  getBluetoothAutoAccept() {
    return this.se.getBluetoothAutoAccept();
  }

  async setBluetoothAutoAccept(enabled, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'setBluetoothAutoAccept', async () => {
      return this.se.setBluetoothAutoAccept(enabled);
    }, requestId);
  }

  async browseBluetoothFiles(targetDir, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'browseBluetoothFiles', async () => {
      return this.se.browseBluetoothFiles(targetDir);
    }, requestId);
  }

  async browseFiles(targetDir, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'browseFiles', async () => {
      return this.se.browseFiles(targetDir);
    }, requestId);
  }

  async deleteFile(targetPath, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'deleteFile', async () => {
      return this.se.deleteFile(targetPath);
    }, requestId);
  }

  async zipFile(targetPath, customZipName = null, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'zipFile', async () => {
      return this.se.zipFile(targetPath, customZipName);
    }, requestId);
  }

  async unzipFile(targetPath, customDestDir = null, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'unzipFile', async () => {
      return this.se.unzipFile(targetPath, customDestDir);
    }, requestId);
  }

  // ─── Scheduled Script Runs ───────────────────────────────────────────────────

  async getSchedulerStatus(requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'getSchedulerStatus', async () => {
      return this.se.getSchedulerStatus();
    }, requestId);
  }

  async createRun(options, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'createRun', async () => {
      return this.se.createRun(options);
    }, requestId);
  }

  listRuns(user, limit = 100, options) {
    return this.se.listRuns(user, limit, options);
  }

  async getRunDetails(runId, user, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'getRunDetails', async () => {
      return this.se.getRunDetails(runId, user);
    }, requestId);
  }

  async stopRun(runId, user, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'stopRun', async () => {
      return this.se.stopRun(runId, user);
    }, requestId);
  }

  listRunArtifacts(runId, user) {
    return this.se.listRunArtifacts(runId, user);
  }

  async sendRunArtifactViaBluetooth(runId, filename, mac, user, requestId = null) {
    return interactionLogger.execute('CEE', 'SE', 'sendRunArtifactViaBluetooth', async () => {
      return this.se.sendRunArtifactViaBluetooth(runId, filename, mac, user);
    }, requestId);
  }

  deleteRunArtifact(runId, filename, user) {
    return this.se.deleteRunArtifact(runId, filename, user);
  }

  onRunEvent(listener) {
    return typeof this.se.onRunEvent === 'function' ? this.se.onRunEvent(listener) : () => {};
  }
}

module.exports = new SchedulingAdapter();
