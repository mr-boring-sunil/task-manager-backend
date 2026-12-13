/**
 * Bluetooth Controller (CEE)
 * HTTP request/response handlers for all /api/v1/bluetooth/* endpoints.
 * Raspberry Pi Task Manager — Communication & Execution Engine
 */

const { sendSuccess, sendError } = require('../utils/response');
const { macParam, scanBody, sendFileBody } = require('../validators/bluetooth.validator');
const processOrchestrator = require('../orchestrators/process.orchestrator');
const { HTTP_STATUS } = require('../../../shared/errors/errorCodes');

/**
 * GET /api/v1/bluetooth/status
 * Returns adapter powered state, address, discoverable flag.
 */
const getStatus = async (req, res, next) => {
  try {
    const state = await processOrchestrator.getBluetoothState(req.user);
    return sendSuccess(res, state, 'Bluetooth adapter state retrieved');
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/v1/bluetooth/devices
 * Returns all known nearby and paired devices.
 */
const listDevices = async (req, res, next) => {
  try {
    const devices = await processOrchestrator.listBluetoothDevices(req.user);
    return sendSuccess(res, { devices, count: devices.length }, 'Bluetooth devices retrieved');
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/v1/bluetooth/devices/paired
 * Returns only paired devices.
 */
const listPairedDevices = async (req, res, next) => {
  try {
    const devices = await processOrchestrator.listPairedBluetoothDevices(req.user);
    return sendSuccess(res, { devices, count: devices.length }, 'Paired Bluetooth devices retrieved');
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/v1/bluetooth/scan
 * Triggers a Bluetooth scan for the given duration (seconds).
 * Body: { duration?: number }
 */
const scanDevices = async (req, res, next) => {
  try {
    const { error, value } = scanBody.validate(req.body || {});
    if (error) {
      return sendError(res, error.details[0].message, 'VALIDATION_ERROR', null, HTTP_STATUS.UNPROCESSABLE_ENTITY);
    }

    const result = await processOrchestrator.scanBluetoothDevices(value.duration, req.user);
    return sendSuccess(res, result, `Bluetooth scan complete — ${result.devices.length} device(s) found`);
  } catch (err) {
    if (err.code === 'BT_SCAN_IN_PROGRESS') {
      return sendError(res, err.message, 'BT_SCAN_IN_PROGRESS', null, HTTP_STATUS.CONFLICT);
    }
    next(err);
  }
};

/**
 * GET /api/v1/bluetooth/devices/:mac
 * Returns detailed info for a single device by MAC.
 */
const getDeviceInfo = async (req, res, next) => {
  try {
    const { error, value } = macParam.validate(req.params);
    if (error) {
      return sendError(res, error.details[0].message, 'VALIDATION_ERROR', null, HTTP_STATUS.UNPROCESSABLE_ENTITY);
    }

    const device = await processOrchestrator.getBluetoothDeviceInfo(value.mac, req.user);
    return sendSuccess(res, device, 'Bluetooth device info retrieved');
  } catch (err) {
    if (err.code === 'BT_DEVICE_NOT_FOUND') {
      return sendError(res, err.message, 'BT_DEVICE_NOT_FOUND', null, HTTP_STATUS.NOT_FOUND);
    }
    next(err);
  }
};

/**
 * POST /api/v1/bluetooth/devices/:mac/connect
 */
const connectDevice = async (req, res, next) => {
  try {
    const { error, value } = macParam.validate(req.params);
    if (error) {
      return sendError(res, error.details[0].message, 'VALIDATION_ERROR', null, HTTP_STATUS.UNPROCESSABLE_ENTITY);
    }

    const result = await processOrchestrator.connectBluetoothDevice(value.mac, req.user, req);
    return sendSuccess(res, result, result.success ? 'Device connected successfully' : 'Connection attempt completed');
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/v1/bluetooth/devices/:mac/disconnect
 */
const disconnectDevice = async (req, res, next) => {
  try {
    const { error, value } = macParam.validate(req.params);
    if (error) {
      return sendError(res, error.details[0].message, 'VALIDATION_ERROR', null, HTTP_STATUS.UNPROCESSABLE_ENTITY);
    }

    const result = await processOrchestrator.disconnectBluetoothDevice(value.mac, req.user, req);
    return sendSuccess(res, result, 'Device disconnected');
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/v1/bluetooth/devices/:mac/pair
 */
const pairDevice = async (req, res, next) => {
  try {
    const { error, value } = macParam.validate(req.params);
    if (error) {
      return sendError(res, error.details[0].message, 'VALIDATION_ERROR', null, HTTP_STATUS.UNPROCESSABLE_ENTITY);
    }

    const result = await processOrchestrator.pairBluetoothDevice(value.mac, req.user, req);
    return sendSuccess(res, result, result.success ? 'Device paired successfully' : 'Pairing attempt completed');
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /api/v1/bluetooth/devices/:mac/pair
 */
const unpairDevice = async (req, res, next) => {
  try {
    const { error, value } = macParam.validate(req.params);
    if (error) {
      return sendError(res, error.details[0].message, 'VALIDATION_ERROR', null, HTTP_STATUS.UNPROCESSABLE_ENTITY);
    }

    const result = await processOrchestrator.unpairBluetoothDevice(value.mac, req.user, req);
    return sendSuccess(res, result, 'Device unpaired');
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/v1/bluetooth/devices/:mac/trust
 */
const trustDevice = async (req, res, next) => {
  try {
    const { error, value } = macParam.validate(req.params);
    if (error) {
      return sendError(res, error.details[0].message, 'VALIDATION_ERROR', null, HTTP_STATUS.UNPROCESSABLE_ENTITY);
    }

    const result = await processOrchestrator.trustBluetoothDevice(value.mac, req.user, req);
    return sendSuccess(res, result, 'Device trusted');
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/v1/bluetooth/discoverable
 * Body: { discoverable: boolean }
 */
const setDiscoverable = async (req, res, next) => {
  try {
    if (!req.body || typeof req.body.discoverable !== 'boolean') {
      return sendError(res, 'discoverable must be a boolean', 'VALIDATION_ERROR', null, HTTP_STATUS.UNPROCESSABLE_ENTITY);
    }
    const enabled = req.body.discoverable;
    const state = await processOrchestrator.setBluetoothDiscoverable(enabled, req.user, req);
    return sendSuccess(res, state, `Bluetooth discoverable mode ${enabled ? 'enabled' : 'disabled'}`);
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/v1/bluetooth/devices/:mac/send-file
 * Body: { filePath: "/home/task-manager/document.pdf" }
 */
const sendFile = async (req, res, next) => {
  try {
    const { error: paramErr, value: paramVal } = macParam.validate(req.params);
    if (paramErr) {
      return sendError(res, paramErr.details[0].message, 'VALIDATION_ERROR', null, HTTP_STATUS.UNPROCESSABLE_ENTITY);
    }

    const { error: bodyErr, value: bodyVal } = sendFileBody.validate(req.body);
    if (bodyErr) {
      return sendError(res, bodyErr.details[0].message, 'VALIDATION_ERROR', null, HTTP_STATUS.UNPROCESSABLE_ENTITY);
    }

    const result = await processOrchestrator.sendBluetoothFile(paramVal.mac, bodyVal.filePath, req.user, req);
    return sendSuccess(
      res,
      result,
      result.success ? `File sent to ${paramVal.mac}` : (result.error || 'File transfer failed')
    );
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/v1/bluetooth/transfers/inbox
 */
const getReceivedFiles = async (req, res, next) => {
  try {
    const files = await processOrchestrator.getBluetoothReceivedFiles(req.user);
    return sendSuccess(res, { files, count: files.length }, 'Received Bluetooth files retrieved');
  } catch (err) {
    next(err);
  }
};

const getTransfers = async (req, res, next) => {
  try {
    const transfers = await processOrchestrator.getBluetoothTransfers(req.user);
    return sendSuccess(res, { transfers, count: transfers.length }, 'Bluetooth transfer history retrieved');
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/v1/bluetooth/transfers/pending
 * Returns list of incoming file transfer requests waiting for accept/reject.
 */
const getPendingTransfers = async (req, res, next) => {
  try {
    const transfers = await processOrchestrator.getPendingBluetoothTransfers(req.user);
    return sendSuccess(res, { transfers, count: transfers.length }, 'Pending Bluetooth transfers retrieved');
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/v1/bluetooth/transfers/pending/:id/accept
 */
const acceptTransfer = async (req, res, next) => {
  try {
    const id = String(req.params.id || '').trim();
    if (!id || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) {
      return sendError(res, 'Invalid transfer ID format', 'VALIDATION_ERROR', null, HTTP_STATUS.UNPROCESSABLE_ENTITY);
    }
    const result = await processOrchestrator.acceptBluetoothTransfer(id, req.user, req);
    return sendSuccess(res, result, result.success ? 'Transfer accepted' : (result.error || 'Failed to accept transfer'));
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/v1/bluetooth/transfers/pending/:id/reject
 */
const rejectTransfer = async (req, res, next) => {
  try {
    const id = String(req.params.id || '').trim();
    if (!id || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) {
      return sendError(res, 'Invalid transfer ID format', 'VALIDATION_ERROR', null, HTTP_STATUS.UNPROCESSABLE_ENTITY);
    }
    const result = await processOrchestrator.rejectBluetoothTransfer(id, req.user, req);
    return sendSuccess(res, result, 'Transfer rejected');
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/v1/bluetooth/transfers/auto-accept
 */
const getAutoAccept = async (req, res, next) => {
  try {
    const autoAccept = await processOrchestrator.getBluetoothAutoAccept(req.user);
    return sendSuccess(res, { autoAccept }, 'Auto-accept setting retrieved');
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/v1/bluetooth/transfers/auto-accept
 * Body: { autoAccept: boolean }
 */
const setAutoAccept = async (req, res, next) => {
  try {
    if (!req.body || typeof req.body.autoAccept !== 'boolean') {
      return sendError(res, 'autoAccept must be a boolean', 'VALIDATION_ERROR', null, HTTP_STATUS.UNPROCESSABLE_ENTITY);
    }
    const enabled = req.body.autoAccept;
    const autoAccept = await processOrchestrator.setBluetoothAutoAccept(enabled, req.user, req);
    return sendSuccess(res, { autoAccept }, `Auto-accept mode ${autoAccept ? 'enabled' : 'disabled'}`);
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/v1/bluetooth/files/browse
 * Query: ?path=/home/task-manager/Downloads
 * Browses directories and files on the Raspberry Pi so users can visually select a file to send.
 */
const browseFiles = async (req, res, next) => {
  try {
    const targetPath = typeof req.query.path === 'string' ? req.query.path.trim() : '';
    const result = await processOrchestrator.browseBluetoothFiles(targetPath, req.user);
    return sendSuccess(res, result, 'Files retrieved');
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getStatus,
  listDevices,
  listPairedDevices,
  scanDevices,
  getDeviceInfo,
  connectDevice,
  disconnectDevice,
  pairDevice,
  unpairDevice,
  trustDevice,
  setDiscoverable,
  sendFile,
  getReceivedFiles,
  getTransfers,
  getPendingTransfers,
  acceptTransfer,
  rejectTransfer,
  getAutoAccept,
  setAutoAccept,
  browseFiles,
};
