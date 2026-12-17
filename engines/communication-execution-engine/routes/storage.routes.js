/**
 * Storage & File Explorer Routes (CEE)
 * REST route declarations for /api/v1/storage/*
 * Raspberry Pi Task Manager — Communication & Execution Engine
 */

const express = require('express');
const router = express.Router();
const { authenticate, authorize, verifyCsrf } = require('../middleware/auth.middleware');
const { mutationRateLimiter } = require('../middleware/rate-limit.middleware');
const ctrl = require('../controllers/storage.controller');

// ─── File Explorer Routes ───────────────────────────────────────────────────
// Browsing directory contents requires active authentication and storage.read permission
router.get('/files/browse', authenticate, authorize('storage.read'), ctrl.browseFiles);
router.get('/files/download', authenticate, authorize('storage.read'), ctrl.downloadFile);

// File deletion strictly requires active authentication, delete permission, and CSRF protection
router.delete('/files', authenticate, authorize('storage.delete'), verifyCsrf, mutationRateLimiter, ctrl.deleteFile);

// File compression (zip) requires active authentication, write permission, and CSRF protection
router.post('/files/zip', authenticate, authorize('storage.write'), verifyCsrf, mutationRateLimiter, ctrl.zipFile);

// File extraction (unzip) requires active authentication, write permission, and CSRF protection
router.post('/files/unzip', authenticate, authorize('storage.write'), verifyCsrf, mutationRateLimiter, ctrl.unzipFile);

module.exports = router;
