/**
 * Scheduling Engine (SE)
 * Public entry point for Linux process management and hardware telemetry.
 * Raspberry Pi Task Manager
 */

const schedulingInterface = require('./interface/scheduling.interface');
const systemMonitor = require('./monitoring/system.monitor');
const runManager = require('./managers/run.manager');
const bluetoothCollector = require('./collectors/bluetooth.collector');
const { seLogger } = require('../../shared/logger/engineLogger');

const init = async (stores = null) => {
  if (stores) {
    const runStore = stores.runStore || (typeof stores.upsertRunArtifact === 'function' ? {
      createRun: (d) => stores.createRun(d),
      getRunById: (id) => stores.getRunById(id),
      listRunsByOwner: (u, l) => stores.listRunsByOwner(u, l),
      listActiveRuns: (owner) => stores.listActiveRuns(owner),
      listHistory: (owner, options) => stores.listHistory(owner, options),
      updateRun: (id, p) => stores.updateRun(id, p),
      upsertArtifact: (d) => stores.upsertRunArtifact(d),
      getArtifact: (r, f) => stores.getRunArtifact(r, f),
      listArtifacts: (r) => stores.listRunArtifacts(r),
      markArtifactSent: (r, f, m) => stores.markRunArtifactSent(r, f, m),
      markArtifactDeleted: (r, f) => stores.markRunArtifactDeleted(r, f),
    } : stores);

    const transferStore = stores.transferStore || (typeof stores.getBluetoothTransferById === 'function' ? {
      upsertTransfer: (d) => stores.upsertBluetoothTransfer(d),
      getById: (id) => stores.getBluetoothTransferById(id),
      getLatestByPath: (p) => stores.getLatestBluetoothTransferByPath(p),
      listTransfers: (l) => stores.listBluetoothTransfers(l),
    } : stores);

    runManager.setStores({ runStore, transferStore });
    bluetoothCollector.setTransferStore(transferStore);
  }
  if (process.env.NODE_ENV !== 'test') {
    systemMonitor.startHistorySampler(1000);
  }
  if (stores) {
    await runManager.reconcileActiveRuns().catch((err) => {
      seLogger.warn(`[SE] Active run reconciliation warning: ${err.message}`);
    });
  }
  seLogger.info('Scheduling Engine initialized');
  return schedulingInterface;
};

const stopHistorySampler = () => {
  systemMonitor.stopHistorySampler();
  runManager.stopPollingLoop();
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
  sendBluetoothFile: (mac, filePath, options) => schedulingInterface.sendBluetoothFile(mac, filePath, options),
  getBluetoothReceivedFiles: () => schedulingInterface.getBluetoothReceivedFiles(),
  getBluetoothTransfers: (limit) => schedulingInterface.getBluetoothTransfers(limit),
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
  // Runs
  getSchedulerStatus: () => schedulingInterface.getSchedulerStatus(),
  createRun: (options) => schedulingInterface.createRun(options),
  listRuns: (user, limit, options) => schedulingInterface.listRuns(user, limit, options),
  getRunDetails: (runId, user) => schedulingInterface.getRunDetails(runId, user),
  stopRun: (runId, user) => schedulingInterface.stopRun(runId, user),
  listRunArtifacts: (runId, user) => schedulingInterface.listRunArtifacts(runId, user),
  sendRunArtifactViaBluetooth: (runId, filename, mac, user) =>
    schedulingInterface.sendRunArtifactViaBluetooth(runId, filename, mac, user),
  deleteRunArtifact: (runId, filename, user) => schedulingInterface.deleteRunArtifact(runId, filename, user),
  onRunEvent: (listener) => schedulingInterface.onRunEvent(listener),
  reconcileActiveRuns: () => schedulingInterface.reconcileActiveRuns(),
};
