/**
 * Bluetooth Routes (CEE)
 * REST route declarations for /api/v1/bluetooth/*
 * Raspberry Pi Task Manager — Communication & Execution Engine
 *
 * RBAC matrix:
 *   GET  /status              → bluetooth.read   (authenticated)
 *   GET  /devices             → bluetooth.read
 *   GET  /devices/paired      → bluetooth.read
 *   POST /scan                → bluetooth.read
 *   GET  /devices/:mac        → bluetooth.read
 *   POST /devices/:mac/connect    → bluetooth.connect + CSRF
 *   POST /devices/:mac/disconnect → bluetooth.connect + CSRF
 *   POST /devices/:mac/pair       → bluetooth.pair    + CSRF
 *   DEL  /devices/:mac/pair       → bluetooth.pair    + CSRF
 *   POST /devices/:mac/trust      → bluetooth.pair    + CSRF
 */

const router = require('express').Router();
const { authenticate, authorize, verifyCsrf } = require('../middleware/auth.middleware');
const ctrl = require('../controllers/bluetooth.controller');

// All bluetooth endpoints require authentication
router.use(authenticate);

// ─── Read-only (bluetooth.read) ───────────────────────────────────────────────
router.get('/status',          authorize('bluetooth.read'), ctrl.getStatus);
router.get('/devices',         authorize('bluetooth.read'), ctrl.listDevices);
router.get('/devices/paired',  authorize('bluetooth.read'), ctrl.listPairedDevices);
router.post('/scan',           authorize('bluetooth.read'), verifyCsrf, ctrl.scanDevices);
router.get('/devices/:mac',    authorize('bluetooth.read'), ctrl.getDeviceInfo);

// ─── Connect / Disconnect (bluetooth.connect) ─────────────────────────────────
router.post('/devices/:mac/connect',    authorize('bluetooth.connect'), verifyCsrf, ctrl.connectDevice);
router.post('/devices/:mac/disconnect', authorize('bluetooth.connect'), verifyCsrf, ctrl.disconnectDevice);

// ─── Pair / Trust (bluetooth.pair) ────────────────────────────────────────────
router.post('/devices/:mac/pair',    authorize('bluetooth.pair'), verifyCsrf, ctrl.pairDevice);
router.delete('/devices/:mac/pair',  authorize('bluetooth.pair'), verifyCsrf, ctrl.unpairDevice);
router.post('/devices/:mac/trust',   authorize('bluetooth.pair'), verifyCsrf, ctrl.trustDevice);

module.exports = router;
