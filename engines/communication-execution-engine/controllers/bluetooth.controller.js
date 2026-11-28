/**
 * Bluetooth Controller (CEE)
 * HTTP request/response handlers for all /api/v1/bluetooth/* endpoints.
 * Raspberry Pi Task Manager — Communication & Execution Engine
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { sendSuccess, sendError } = require('../utils/response');
const { macParam, scanBody } = require('../validators/bluetooth.validator');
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
    const enabled = Boolean(req.body && req.body.discoverable);
    const state = await processOrchestrator.setBluetoothDiscoverable(enabled, req.user, req);
    return sendSuccess(res, state, `Bluetooth discoverable mode ${enabled ? 'enabled' : 'disabled'}`);
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/v1/bluetooth/devices/:mac/send-file
 * Supports either:
 *  - Raw binary body (Content-Type: application/octet-stream) with `x-file-name` header
 *  - JSON body { filePath: "/path/on/pi" }
 */
const sendFile = async (req, res, next) => {
  let tempFilePath = null;
  try {
    const { error, value } = macParam.validate(req.params);
    if (error) {
      return sendError(res, error.details[0].message, 'VALIDATION_ERROR', null, HTTP_STATUS.UNPROCESSABLE_ENTITY);
    }

    let targetPath = null;

    if (Buffer.isBuffer(req.body) && req.body.length > 0) {
      const rawName = req.headers['x-file-name'] || 'bluetooth-upload.bin';
      const safeName = path.basename(String(rawName)).replace(/[^a-zA-Z0-9._-]/g, '_') || 'upload.bin';
      tempFilePath = path.join(os.tmpdir(), `bt-send-${Date.now()}-${safeName}`);
      fs.writeFileSync(tempFilePath, req.body);
      targetPath = tempFilePath;
    } else if (req.body && typeof req.body.filePath === 'string' && req.body.filePath.trim()) {
      targetPath = req.body.filePath.trim();
    } else {
      return sendError(res, 'Provide a file upload or a valid filePath on the Raspberry Pi', 'VALIDATION_ERROR', null, HTTP_STATUS.UNPROCESSABLE_ENTITY);
    }

    const result = await processOrchestrator.sendBluetoothFile(value.mac, targetPath, req.user, req);
    return sendSuccess(
      res,
      result,
      result.success ? `File sent to ${value.mac}` : (result.error || 'File transfer failed')
    );
  } catch (err) {
    next(err);
  } finally {
    if (tempFilePath && fs.existsSync(tempFilePath)) {
      try { fs.unlinkSync(tempFilePath); } catch (_) {}
    }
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
};
