/**
 * Scheduling Engine Public Interface
 * Defines the public contract exposed by the Scheduling Engine to other engines.
 * Raspberry Pi Task Manager — Scheduling Engine
 */

const processManager = require('../managers/process.manager');
const systemMonitor = require('../monitoring/system.monitor');
const bluetoothManager = require('../managers/bluetooth.manager');
const fileManager = require('../managers/file.manager');
const runManager = require('../managers/run.manager');
const { seLogger } = require('../../../shared/logger/engineLogger');

class SchedulingEngineInterface {
  async listProcesses(options = {}) {
    seLogger.debug('listProcesses invoked', { options });
    return processManager.listProcesses(options);
  }

  async getActiveUsers() {
    seLogger.debug('getActiveUsers invoked');
    return processManager.getActiveUsers();
  }

  async getProcess(pid) {
    seLogger.debug('getProcess invoked', { pid });
    return processManager.getProcess(pid);
  }

  async createProcess(options = {}) {
    seLogger.info('createProcess invoked', { command: options.command });
    return processManager.createProcess(options);
  }

  async terminateProcess(pid, options = {}) {
    seLogger.info('terminateProcess invoked', { pid });
    return processManager.terminateProcess(pid, options);
  }

  async pauseProcess(pid) {
    seLogger.info('pauseProcess invoked', { pid });
    return processManager.pauseProcess(pid);
  }

  async resumeProcess(pid) {
    seLogger.info('resumeProcess invoked', { pid });
    return processManager.resumeProcess(pid);
  }

  async changePriority(pid, priority) {
    seLogger.info('changePriority invoked', { pid, priority });
    return processManager.changePriority(pid, priority);
  }

  async getSystemMetrics() {
    seLogger.debug('getSystemMetrics invoked');
    return systemMonitor.getOverviewMetrics();
  }

  async getMetricsHistory(windowSeconds = 60) {
    seLogger.debug('getMetricsHistory invoked', { windowSeconds });
    return systemMonitor.getMetricsHistory(windowSeconds);
  }

  async getCpuMetrics() {
    seLogger.debug('getCpuMetrics invoked');
    return systemMonitor.getCpuMetrics();
  }

  async getMemoryMetrics() {
    seLogger.debug('getMemoryMetrics invoked');
    return systemMonitor.getMemoryMetrics();
  }

  async getDiskMetrics() {
    seLogger.debug('getDiskMetrics invoked');
    return systemMonitor.getDiskMetrics();
  }

  async getNetworkMetrics() {
    seLogger.debug('getNetworkMetrics invoked');
    return systemMonitor.getNetworkMetrics();
  }

  async getTemperatureMetrics() {
    seLogger.debug('getTemperatureMetrics invoked');
    return systemMonitor.getTemperatureMetrics();
  }

  // ─── Bluetooth Management ────────────────────────────────────────────────────

  async getBluetoothState() {
    seLogger.debug('getBluetoothState invoked');
    return bluetoothManager.getPoweredState();
  }

  async scanBluetoothDevices(durationSec = 10) {
    seLogger.info('scanBluetoothDevices invoked', { durationSec });
    return bluetoothManager.scanDevices(durationSec);
  }

  async isBluetoothScanActive() {
    return bluetoothManager.isScanActive();
  }

  async listBluetoothDevices() {
    seLogger.debug('listBluetoothDevices invoked');
    return bluetoothManager.listDevices();
  }

  async listPairedBluetoothDevices() {
    seLogger.debug('listPairedBluetoothDevices invoked');
    return bluetoothManager.listPairedDevices();
  }

  async getBluetoothDeviceInfo(mac) {
    seLogger.debug('getBluetoothDeviceInfo invoked', { mac });
    return bluetoothManager.getDeviceInfo(mac);
  }

  async connectBluetoothDevice(mac) {
    seLogger.info('connectBluetoothDevice invoked', { mac });
    return bluetoothManager.connectDevice(mac);
  }

  async disconnectBluetoothDevice(mac) {
    seLogger.info('disconnectBluetoothDevice invoked', { mac });
    return bluetoothManager.disconnectDevice(mac);
  }

  async pairBluetoothDevice(mac) {
    seLogger.info('pairBluetoothDevice invoked', { mac });
    return bluetoothManager.pairDevice(mac);
  }

  async unpairBluetoothDevice(mac) {
    seLogger.info('unpairBluetoothDevice invoked', { mac });
    return bluetoothManager.unpairDevice(mac);
  }

  async trustBluetoothDevice(mac) {
    seLogger.info('trustBluetoothDevice invoked', { mac });
    return bluetoothManager.trustDevice(mac);
  }

  async setBluetoothDiscoverable(enabled) {
    seLogger.info('setBluetoothDiscoverable invoked', { enabled });
    return bluetoothManager.setDiscoverable(enabled);
  }

  async sendBluetoothFile(mac, filePath, options) {
    seLogger.info('sendBluetoothFile invoked', { mac, filePath });
    return bluetoothManager.sendFile(mac, filePath, options);
  }

  async getBluetoothReceivedFiles() {
    seLogger.debug('getBluetoothReceivedFiles invoked');
    return bluetoothManager.getReceivedFiles();
  }

  getBluetoothTransfers(limit = 50) {
    return bluetoothManager.getTransfers(limit);
  }

  getPendingBluetoothTransfers() {
    return bluetoothManager.getPendingTransfers();
  }

  acceptBluetoothTransfer(id) {
    seLogger.info('acceptBluetoothTransfer invoked', { id });
    return bluetoothManager.acceptTransfer(id);
  }

  rejectBluetoothTransfer(id) {
    seLogger.info('rejectBluetoothTransfer invoked', { id });
    return bluetoothManager.rejectTransfer(id);
  }

  getBluetoothAutoAccept() {
    return bluetoothManager.getAutoAccept();
  }

  setBluetoothAutoAccept(enabled) {
    seLogger.info('setBluetoothAutoAccept invoked', { enabled });
    return bluetoothManager.setAutoAccept(enabled);
  }

  async browseBluetoothFiles(targetDir) {
    seLogger.debug('browseBluetoothFiles invoked', { targetDir });
    return fileManager.browseFiles(targetDir);
  }

  async browseFiles(targetDir) {
    seLogger.debug('browseFiles invoked', { targetDir });
    return fileManager.browseFiles(targetDir);
  }

  async deleteFile(targetPath) {
    seLogger.info('deleteFile invoked', { targetPath });
    return fileManager.deleteFile(targetPath);
  }

  async zipFile(targetPath, customZipName) {
    seLogger.info('zipFile invoked', { targetPath, customZipName });
    return fileManager.zipFile(targetPath, customZipName);
  }

  async unzipFile(targetPath, customDestDir) {
    seLogger.info('unzipFile invoked', { targetPath, customDestDir });
    return fileManager.unzipFile(targetPath, customDestDir);
  }

  // ─── Scheduled Script Runs ───────────────────────────────────────────────────

  async getSchedulerStatus() {
    return runManager.getSchedulerStatus();
  }

  async createRun(options) {
    seLogger.info('createRun invoked', { filePath: options.filePath, policy: options.policy });
    return runManager.createRun(options);
  }

  listRuns(user, limit, options) {
    return runManager.listRuns(user, limit, options);
  }

  async getRunDetails(runId, user) {
    return runManager.getRunDetails(runId, user);
  }

  async stopRun(runId, user) {
    seLogger.info('stopRun invoked', { runId });
    return runManager.stopRun(runId, user);
  }

  listRunArtifacts(runId, user) {
    return runManager.listArtifacts(runId, user);
  }

  async sendRunArtifactViaBluetooth(runId, filename, mac, user) {
    seLogger.info('sendRunArtifactViaBluetooth invoked', { runId, filename, mac });
    return runManager.sendArtifactViaBluetooth(runId, filename, mac, user);
  }

  deleteRunArtifact(runId, filename, user) {
    seLogger.info('deleteRunArtifact invoked', { runId, filename });
    return runManager.deleteArtifact(runId, filename, user);
  }

  onRunEvent(listener) {
    return runManager.onRunEvent(listener);
  }

  async reconcileActiveRuns() {
    return runManager.reconcileActiveRuns();
  }
}

module.exports = new SchedulingEngineInterface();
