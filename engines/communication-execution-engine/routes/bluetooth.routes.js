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

const express = require('express');
const router = express.Router();
const { authenticate, authorize, verifyCsrf } = require('../middleware/auth.middleware');
const { mutationRateLimiter } = require('../middleware/rate-limit.middleware');
const ctrl = require('../controllers/bluetooth.controller');

// All bluetooth endpoints require authentication
router.use(authenticate);

// ─── Read-only (bluetooth.read) ───────────────────────────────────────────────
router.get('/status',          authorize('bluetooth.read'), ctrl.getStatus);
router.get('/devices',         authorize('bluetooth.read'), ctrl.listDevices);
router.get('/devices/paired',  authorize('bluetooth.read'), ctrl.listPairedDevices);
router.post('/scan',           authorize('bluetooth.read'), verifyCsrf, mutationRateLimiter, ctrl.scanDevices);
router.get('/devices/:mac',    authorize('bluetooth.read'), ctrl.getDeviceInfo);

// ─── Connect / Disconnect (bluetooth.connect) ─────────────────────────────────
router.post('/devices/:mac/connect',    authorize('bluetooth.connect'), verifyCsrf, mutationRateLimiter, ctrl.connectDevice);
router.post('/devices/:mac/disconnect', authorize('bluetooth.connect'), verifyCsrf, mutationRateLimiter, ctrl.disconnectDevice);

// ─── Pair / Trust (bluetooth.pair) ────────────────────────────────────────────
router.post('/devices/:mac/pair',    authorize('bluetooth.pair'), verifyCsrf, mutationRateLimiter, ctrl.pairDevice);
router.delete('/devices/:mac/pair',  authorize('bluetooth.pair'), verifyCsrf, mutationRateLimiter, ctrl.unpairDevice);
router.post('/devices/:mac/trust',   authorize('bluetooth.pair'), verifyCsrf, mutationRateLimiter, ctrl.trustDevice);

// ─── Discoverable & File Transfer (bluetooth.connect / bluetooth.read) ────────
router.post('/discoverable', authorize('bluetooth.connect'), verifyCsrf, mutationRateLimiter, ctrl.setDiscoverable);
router.post('/devices/:mac/send-file', authorize('bluetooth.connect'), verifyCsrf, mutationRateLimiter, ctrl.sendFile);
router.get('/files/browse', authorize('bluetooth.read'), ctrl.browseFiles);
router.get('/transfers/inbox', authorize('bluetooth.read'), ctrl.getReceivedFiles);
router.get('/transfers/history', authorize('bluetooth.read'), ctrl.getTransfers);
router.get('/transfers/pending', authorize('bluetooth.read'), ctrl.getPendingTransfers);
router.post('/transfers/pending/:id/accept', authorize('bluetooth.connect'), verifyCsrf, mutationRateLimiter, ctrl.acceptTransfer);
router.post('/transfers/pending/:id/reject', authorize('bluetooth.connect'), verifyCsrf, mutationRateLimiter, ctrl.rejectTransfer);
router.get('/transfers/auto-accept', authorize('bluetooth.read'), ctrl.getAutoAccept);
router.post('/transfers/auto-accept', authorize('bluetooth.connect'), verifyCsrf, mutationRateLimiter, ctrl.setAutoAccept);

module.exports = router;
