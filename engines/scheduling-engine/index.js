/**
 * Scheduling Engine (SE)
 * Public entry point for Linux process management and hardware telemetry.
 * Raspberry Pi Task Manager
 */

const schedulingInterface = require('./interface/scheduling.interface');
const systemMonitor = require('./monitoring/system.monitor');
const { seLogger } = require('../../shared/logger/engineLogger');

const init = async () => {
  if (process.env.NODE_ENV !== 'test') {
    systemMonitor.startHistorySampler(1000);
  }
  seLogger.info('Scheduling Engine initialized');
  return schedulingInterface;
};

const stopHistorySampler = () => {
  systemMonitor.stopHistorySampler();
};

module.exports = {
  init,
  stopHistorySampler,
  interface: schedulingInterface,
  // Direct export of interface methods for convenient direct JS calls
  listProcesses: (options) => schedulingInterface.listProcesses(options),
  getActiveUsers: () => schedulingInterface.getActiveUsers(),
  getProcess: (pid) => schedulingInterface.getProcess(pid),
  createProcess: (options) => schedulingInterface.createProcess(options),
  terminateProcess: (pid, options) => schedulingInterface.terminateProcess(pid, options),
  pauseProcess: (pid) => schedulingInterface.pauseProcess(pid),
  resumeProcess: (pid) => schedulingInterface.resumeProcess(pid),
  changePriority: (pid, priority) => schedulingInterface.changePriority(pid, priority),
  getSystemMetrics: () => schedulingInterface.getSystemMetrics(),
  getCpuMetrics: () => schedulingInterface.getCpuMetrics(),
  getMemoryMetrics: () => schedulingInterface.getMemoryMetrics(),
  getDiskMetrics: () => schedulingInterface.getDiskMetrics(),
  getNetworkMetrics: () => schedulingInterface.getNetworkMetrics(),
  getTemperatureMetrics: () => schedulingInterface.getTemperatureMetrics(),
  // Bluetooth
  getBluetoothState: () => schedulingInterface.getBluetoothState(),
  scanBluetoothDevices: (durationSec) => schedulingInterface.scanBluetoothDevices(durationSec),
  isBluetoothScanActive: () => schedulingInterface.isBluetoothScanActive(),
  listBluetoothDevices: () => schedulingInterface.listBluetoothDevices(),
  listPairedBluetoothDevices: () => schedulingInterface.listPairedBluetoothDevices(),
  getBluetoothDeviceInfo: (mac) => schedulingInterface.getBluetoothDeviceInfo(mac),
  connectBluetoothDevice: (mac) => schedulingInterface.connectBluetoothDevice(mac),
  disconnectBluetoothDevice: (mac) => schedulingInterface.disconnectBluetoothDevice(mac),
  pairBluetoothDevice: (mac) => schedulingInterface.pairBluetoothDevice(mac),
  unpairBluetoothDevice: (mac) => schedulingInterface.unpairBluetoothDevice(mac),
  trustBluetoothDevice: (mac) => schedulingInterface.trustBluetoothDevice(mac),
  setBluetoothDiscoverable: (enabled) => schedulingInterface.setBluetoothDiscoverable(enabled),
  sendBluetoothFile: (mac, filePath) => schedulingInterface.sendBluetoothFile(mac, filePath),
  getBluetoothReceivedFiles: () => schedulingInterface.getBluetoothReceivedFiles(),
  getPendingBluetoothTransfers: () => schedulingInterface.getPendingBluetoothTransfers(),
  acceptBluetoothTransfer: (id) => schedulingInterface.acceptBluetoothTransfer(id),
  rejectBluetoothTransfer: (id) => schedulingInterface.rejectBluetoothTransfer(id),
  getBluetoothAutoAccept: () => schedulingInterface.getBluetoothAutoAccept(),
  setBluetoothAutoAccept: (enabled) => schedulingInterface.setBluetoothAutoAccept(enabled),
  browseBluetoothFiles: (targetDir) => schedulingInterface.browseBluetoothFiles(targetDir),
  browseFiles: (targetDir) => schedulingInterface.browseFiles(targetDir),
  deleteFile: (targetPath) => schedulingInterface.deleteFile(targetPath),
  zipFile: (targetPath, customZipName) => schedulingInterface.zipFile(targetPath, customZipName),
  unzipFile: (targetPath, customDestDir) => schedulingInterface.unzipFile(targetPath, customDestDir),
};
