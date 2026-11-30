/**
 * Process Service Orchestrator
 * Coordinates cross-engine flows between Scheduling Engine and Database & Security Engine.
 * Raspberry Pi Task Manager — Communication & Execution Engine
 */

const schedulingAdapter = require('../adapters/scheduling.adapter');
const securityAdapter = require('../adapters/security.adapter');
const generateRequestId = require('../../../shared/utils/generateRequestId');

class ProcessOrchestrator {
  constructor(seAdapter = schedulingAdapter, dseAdapter = securityAdapter) {
    this.se = seAdapter;
    this.dse = dseAdapter;
  }

  /**
   * Flow A: Retrieve process list with optional role-based filtering
   */
  async listProcesses(options = {}, user = null) {
    const reqId = generateRequestId('proc_list');
    return this.se.listProcesses({ ...options, user }, reqId);
  }

  /**
   * Retrieve distinct users running processes on the system
   */
  async listActiveUsers() {
    const reqId = generateRequestId('proc_users');
    return this.se.getActiveUsers(reqId);
  }

  /**
   * Retrieve single process details
   */
  async getProcess(pid) {
    const reqId = generateRequestId('proc_get');
    return this.se.getProcess(pid, reqId);
  }

  /**
   * Flow C: Create a permitted process with authorization and auditing
   */
  async createProcess(options, user = null) {
    const reqId = generateRequestId('proc_create');

    // 1. Authorize with DSE
    await this.dse.authorizeAction(user, 'process:create', options.command, reqId);

    try {
      // 2. Spawn via SE, passing user context for process ownership
      const result = await this.se.createProcess({ ...options, user }, reqId);

      // 3. Record Audit event via DSE
      await this.dse.recordAuditEvent({
        user,
        action: 'process:create',
        resource: options.command,
        resource_id: result.pid,
        status: 'SUCCESS',
        request_id: reqId,
        details: { command: options.command, args: options.arguments || options.args, pid: result.pid },
      }, reqId);

      return result;
    } catch (err) {
      await this.dse.recordAuditEvent({
        user,
        action: 'process:create',
        resource: options.command,
        status: 'FAILURE',
        request_id: reqId,
        details: { error: err.message },
      }, reqId).catch(() => {});
      throw err;
    }
  }

  /**
   * Flow B: Terminate a process with authorization and auditing
   */
  async terminateProcess(pid, signal = 'SIGTERM', user = null) {
    const reqId = generateRequestId('proc_term');

    // 1. Authorize with DSE
    await this.dse.authorizeAction(user, 'process:terminate', { pid }, reqId);

    try {
      // 2. Signal via SE
      const result = await this.se.terminateProcess(pid, { signal, graceful: true }, reqId);

      // 3. Audit via DSE
      await this.dse.recordAuditEvent({
        user,
        action: 'process:terminate',
        resource: pid,
        resource_id: pid,
        status: 'SUCCESS',
        request_id: reqId,
        details: { signal: result.signal, escalated: result.escalated },
      }, reqId);

      return result;
    } catch (err) {
      await this.dse.recordAuditEvent({
        user,
        action: 'process:terminate',
        resource: pid,
        resource_id: pid,
        status: 'FAILURE',
        request_id: reqId,
        details: { error: err.message },
      }, reqId).catch(() => {});
      throw err;
    }
  }

  /**
   * Pause a process (SIGSTOP)
   */
  async pauseProcess(pid, user = null) {
    const reqId = generateRequestId('proc_pause');

    await this.dse.authorizeAction(user, 'process:pause', { pid }, reqId);

    try {
      const result = await this.se.pauseProcess(pid, reqId);

      await this.dse.recordAuditEvent({
        user,
        action: 'process:pause',
        resource: pid,
        resource_id: pid,
        status: 'SUCCESS',
        request_id: reqId,
      }, reqId);

      return result;
    } catch (err) {
      await this.dse.recordAuditEvent({
        user,
        action: 'process:pause',
        resource: pid,
        resource_id: pid,
        status: 'FAILURE',
        request_id: reqId,
        details: { error: err.message },
      }, reqId).catch(() => {});
      throw err;
    }
  }

  /**
   * Resume a process (SIGCONT)
   */
  async resumeProcess(pid, user = null) {
    const reqId = generateRequestId('proc_resume');

    await this.dse.authorizeAction(user, 'process:resume', { pid }, reqId);

    try {
      const result = await this.se.resumeProcess(pid, reqId);

      await this.dse.recordAuditEvent({
        user,
        action: 'process:resume',
        resource: pid,
        resource_id: pid,
        status: 'SUCCESS',
        request_id: reqId,
      }, reqId);

      return result;
    } catch (err) {
      await this.dse.recordAuditEvent({
        user,
        action: 'process:resume',
        resource: pid,
        resource_id: pid,
        status: 'FAILURE',
        request_id: reqId,
        details: { error: err.message },
      }, reqId).catch(() => {});
      throw err;
    }
  }

  /**
   * Flow D: Change process priority with authorization and auditing
   */
  async changePriority(pid, priority, user = null) {
    const reqId = generateRequestId('proc_prio');

    await this.dse.authorizeAction(user, 'process:priority', { pid, priority }, reqId);

    try {
      const result = await this.se.changePriority(pid, priority, reqId);

      await this.dse.recordAuditEvent({
        user,
        action: 'process:priority',
        resource: pid,
        resource_id: pid,
        status: 'SUCCESS',
        request_id: reqId,
        details: { priority: result.priority },
      }, reqId);

      return result;
    } catch (err) {
      await this.dse.recordAuditEvent({
        user,
        action: 'process:priority',
        resource: pid,
        resource_id: pid,
        status: 'FAILURE',
        request_id: reqId,
        details: { error: err.message },
      }, reqId).catch(() => {});
      throw err;
    }
  }

  // ─── Bluetooth Orchestration ─────────────────────────────────────────────────

  /**
   * Get Bluetooth adapter state (read — no RBAC escalation beyond bluetooth.read)
   */
  async getBluetoothState(user = null) {
    const reqId = generateRequestId('bt_status');
    await this.dse.authorizeAction(user, 'bluetooth:read', null, reqId);
    return this.se.getBluetoothState(reqId);
  }

  /**
   * List all known Bluetooth devices.
   */
  async listBluetoothDevices(user = null) {
    const reqId = generateRequestId('bt_list');
    await this.dse.authorizeAction(user, 'bluetooth:read', null, reqId);
    return this.se.listBluetoothDevices(reqId);
  }

  /**
   * List only paired Bluetooth devices.
   */
  async listPairedBluetoothDevices(user = null) {
    const reqId = generateRequestId('bt_paired');
    await this.dse.authorizeAction(user, 'bluetooth:read', null, reqId);
    return this.se.listPairedBluetoothDevices(reqId);
  }

  /**
   * Trigger a Bluetooth device scan.
   */
  async scanBluetoothDevices(durationSec = 10, user = null) {
    const reqId = generateRequestId('bt_scan');
    await this.dse.authorizeAction(user, 'bluetooth:read', null, reqId);

    try {
      const result = await this.se.scanBluetoothDevices(durationSec, reqId);

      await this.dse.recordBluetoothEvent({
        user,
        action: 'scan',
        deviceMac: 'N/A',
        status: 'SUCCESS',
        ipAddress: null,
        requestId: reqId,
        details: { devicesFound: result.devices.length, durationSec },
      }, reqId).catch(() => {});

      return result;
    } catch (err) {
      await this.dse.recordBluetoothEvent({
        user,
        action: 'scan',
        deviceMac: 'N/A',
        status: 'FAILURE',
        requestId: reqId,
        details: { error: err.message },
      }, reqId).catch(() => {});
      throw err;
    }
  }

  /**
   * Get detailed info for a single Bluetooth device.
   */
  async getBluetoothDeviceInfo(mac, user = null) {
    const reqId = generateRequestId('bt_info');
    await this.dse.authorizeAction(user, 'bluetooth:read', { mac }, reqId);
    return this.se.getBluetoothDeviceInfo(mac, reqId);
  }

  /**
   * Connect to a Bluetooth device.
   */
  async connectBluetoothDevice(mac, user = null, req = null) {
    const reqId = generateRequestId('bt_connect');
    await this.dse.authorizeAction(user, 'bluetooth:connect', { mac }, reqId);

    const result = await this.se.connectBluetoothDevice(mac, reqId);

    await this.dse.recordBluetoothEvent({
      user,
      action: 'connect',
      deviceMac: mac,
      status: result.success ? 'SUCCESS' : 'FAILURE',
      ipAddress: req?.ip || null,
      requestId: reqId,
      details: result.error ? { error: result.error } : null,
    }).catch(() => {});

    return result;
  }

  /**
   * Disconnect from a Bluetooth device.
   */
  async disconnectBluetoothDevice(mac, user = null, req = null) {
    const reqId = generateRequestId('bt_disconnect');
    await this.dse.authorizeAction(user, 'bluetooth:connect', { mac }, reqId);

    const result = await this.se.disconnectBluetoothDevice(mac, reqId);

    await this.dse.recordBluetoothEvent({
      user,
      action: 'disconnect',
      deviceMac: mac,
      status: result.success ? 'SUCCESS' : 'FAILURE',
      ipAddress: req?.ip || null,
      requestId: reqId,
    }).catch(() => {});

    return result;
  }

  /**
   * Pair a Bluetooth device.
   */
  async pairBluetoothDevice(mac, user = null, req = null) {
    const reqId = generateRequestId('bt_pair');
    await this.dse.authorizeAction(user, 'bluetooth:pair', { mac }, reqId);

    const result = await this.se.pairBluetoothDevice(mac, reqId);

    await this.dse.recordBluetoothEvent({
      user,
      action: 'pair',
      deviceMac: mac,
      status: result.success ? 'SUCCESS' : 'FAILURE',
      ipAddress: req?.ip || null,
      requestId: reqId,
      details: result.error ? { error: result.error } : null,
    }).catch(() => {});

    return result;
  }

  /**
   * Unpair (remove) a Bluetooth device.
   */
  async unpairBluetoothDevice(mac, user = null, req = null) {
    const reqId = generateRequestId('bt_unpair');
    await this.dse.authorizeAction(user, 'bluetooth:pair', { mac }, reqId);

    const result = await this.se.unpairBluetoothDevice(mac, reqId);

    await this.dse.recordBluetoothEvent({
      user,
      action: 'unpair',
      deviceMac: mac,
      status: result.success ? 'SUCCESS' : 'FAILURE',
      ipAddress: req?.ip || null,
      requestId: reqId,
    }).catch(() => {});

    return result;
  }

  /**
   * Trust a Bluetooth device.
   */
  async trustBluetoothDevice(mac, user = null, req = null) {
    const reqId = generateRequestId('bt_trust');
    await this.dse.authorizeAction(user, 'bluetooth:pair', { mac }, reqId);

    const result = await this.se.trustBluetoothDevice(mac, reqId);

    await this.dse.recordBluetoothEvent({
      user,
      action: 'trust',
      deviceMac: mac,
      status: result.success ? 'SUCCESS' : 'FAILURE',
      ipAddress: req?.ip || null,
      requestId: reqId,
    }).catch(() => {});

    return result;
  }

  /**
   * Toggle adapter discoverable mode.
   */
  async setBluetoothDiscoverable(enabled, user = null, req = null) {
    const reqId = generateRequestId('bt_disc');
    await this.dse.authorizeAction(user, 'bluetooth:connect', { discoverable: enabled }, reqId);
    const result = await this.se.setBluetoothDiscoverable(enabled, reqId);
    await this.dse.recordAuditEvent({
      user,
      action: 'bluetooth:discoverable',
      resource_type: 'bluetooth_adapter',
      resource_id: result.address || 'adapter',
      status: 'SUCCESS',
      ip_address: req?.ip || 'unknown',
      request_id: reqId,
      details: { discoverable: enabled },
    }, reqId).catch(() => {});
    return result;
  }

  /**
   * Send a file to a Bluetooth device via OBEX.
   */
  async sendBluetoothFile(mac, filePath, user = null, req = null) {
    const reqId = generateRequestId('bt_send');
    await this.dse.authorizeAction(user, 'bluetooth:connect', { mac, filePath }, reqId);
    const result = await this.se.sendBluetoothFile(mac, filePath, reqId);
    await this.dse.recordAuditEvent({
      user,
      action: 'bluetooth:send_file',
      resource_type: 'bluetooth_device',
      resource_id: mac,
      status: result.success ? 'SUCCESS' : 'FAILURE',
      ip_address: req?.ip || 'unknown',
      request_id: reqId,
      details: { mac, fileName: result.fileName || filePath, error: result.error },
    }, reqId).catch(() => {});
    return result;
  }

  /**
   * List received Bluetooth files on the Raspberry Pi.
   */
  async getBluetoothReceivedFiles(user = null) {
    const reqId = generateRequestId('bt_inbox');
    await this.dse.authorizeAction(user, 'bluetooth:read', null, reqId);
    return this.se.getBluetoothReceivedFiles(reqId);
  }

  /**
   * Get pending incoming Bluetooth transfer authorization requests.
   */
  async getPendingBluetoothTransfers(user = null) {
    const reqId = generateRequestId('bt_pending');
    await this.dse.authorizeAction(user, 'bluetooth:read', null, reqId);
    return this.se.getPendingBluetoothTransfers(reqId);
  }

  /**
   * Accept an incoming Bluetooth file transfer request.
   */
  async acceptBluetoothTransfer(id, user = null, req = null) {
    const reqId = generateRequestId('bt_accept');
    await this.dse.authorizeAction(user, 'bluetooth:connect', { id }, reqId);
    const result = await this.se.acceptBluetoothTransfer(id, reqId);
    await this.dse.recordAuditEvent({
      user,
      action: 'bluetooth:transfer_accept',
      resource_type: 'bluetooth_transfer',
      resource_id: id,
      status: result.success ? 'SUCCESS' : 'FAILURE',
      ip_address: req?.ip || 'unknown',
      request_id: reqId,
      details: { id, fileName: result.name, error: result.error },
    }, reqId).catch(() => {});
    return result;
  }

  /**
   * Reject an incoming Bluetooth file transfer request.
   */
  async rejectBluetoothTransfer(id, user = null, req = null) {
    const reqId = generateRequestId('bt_reject');
    await this.dse.authorizeAction(user, 'bluetooth:connect', { id }, reqId);
    const result = await this.se.rejectBluetoothTransfer(id, reqId);
    await this.dse.recordAuditEvent({
      user,
      action: 'bluetooth:transfer_reject',
      resource_type: 'bluetooth_transfer',
      resource_id: id,
      status: result.success ? 'SUCCESS' : 'FAILURE',
      ip_address: req?.ip || 'unknown',
      request_id: reqId,
      details: { id, fileName: result.name },
    }, reqId).catch(() => {});
    return result;
  }

  /**
   * Get auto-accept state.
   */
  async getBluetoothAutoAccept(user = null) {
    const reqId = generateRequestId('bt_auto_get');
    await this.dse.authorizeAction(user, 'bluetooth:read', null, reqId);
    return this.se.getBluetoothAutoAccept();
  }

  /**
   * Set auto-accept state.
   */
  async setBluetoothAutoAccept(enabled, user = null, req = null) {
    const reqId = generateRequestId('bt_auto_set');
    await this.dse.authorizeAction(user, 'bluetooth:connect', { autoAccept: enabled }, reqId);
    const result = await this.se.setBluetoothAutoAccept(enabled, reqId);
    await this.dse.recordAuditEvent({
      user,
      action: 'bluetooth:auto_accept',
      resource_type: 'bluetooth_adapter',
      resource_id: 'auto_accept',
      status: 'SUCCESS',
      ip_address: req?.ip || 'unknown',
      request_id: reqId,
      details: { autoAccept: enabled },
    }, reqId).catch(() => {});
    return result;
  }

  /**
   * Browse files and directories on Raspberry Pi for selection in Bluetooth transfer.
   */
  async browseBluetoothFiles(targetDir, user = null) {
    const reqId = generateRequestId('bt_browse');
    await this.dse.authorizeAction(user, 'bluetooth:read', { targetDir }, reqId);
    return this.se.browseBluetoothFiles(targetDir, reqId);
  }

  /**
   * Browse files and directories in centralized File Explorer.
   */
  async browseFiles(targetDir, user = null) {
    const reqId = generateRequestId('fs_browse');
    if (user) {
      await this.dse.authorizeAction(user, 'storage:read', { targetDir }, reqId);
    }
    return this.se.browseFiles(targetDir, reqId);
  }

  /**
   * Delete a file or directory safely in File Explorer.
   */
  async deleteFile(targetPath, user = null, req = null) {
    const reqId = generateRequestId('fs_delete');
    await this.dse.authorizeAction(user, 'storage:delete', { targetPath }, reqId);
    const result = await this.se.deleteFile(targetPath, reqId);

    await this.dse.recordAuditEvent({
      username: user ? user.username : 'system',
      action: 'storage:file_delete',
      resource_type: 'filesystem',
      resource_id: targetPath,
      status: 'SUCCESS',
      ip_address: req?.ip || 'unknown',
      request_id: reqId,
      details: result,
    }, reqId).catch(() => {});

    return result;
  }

  /**
   * Compress (zip) a file or directory in File Explorer.
   */
  async zipFile(targetPath, user = null, req = null, customZipName = null) {
    const reqId = generateRequestId('fs_zip');
    await this.dse.authorizeAction(user, 'storage:write', { targetPath }, reqId);
    const result = await this.se.zipFile(targetPath, customZipName, reqId);

    await this.dse.recordAuditEvent({
      username: user ? user.username : 'system',
      action: 'storage:file_zip',
      resource_type: 'filesystem',
      resource_id: targetPath,
      status: 'SUCCESS',
      ip_address: req?.ip || 'unknown',
      request_id: reqId,
      details: result,
    }, reqId).catch(() => {});

    return result;
  }

  /**
   * Extract (unzip) a .zip archive in File Explorer.
   */
  async unzipFile(targetPath, user = null, req = null, customDestDir = null) {
    const reqId = generateRequestId('fs_unzip');
    await this.dse.authorizeAction(user, 'storage:write', { targetPath }, reqId);
    const result = await this.se.unzipFile(targetPath, customDestDir, reqId);

    await this.dse.recordAuditEvent({
      username: user ? user.username : 'system',
      action: 'storage:file_unzip',
      resource_type: 'filesystem',
      resource_id: targetPath,
      status: 'SUCCESS',
      ip_address: req?.ip || 'unknown',
      request_id: reqId,
      details: result,
    }, reqId).catch(() => {});

    return result;
  }
}

module.exports = new ProcessOrchestrator();
