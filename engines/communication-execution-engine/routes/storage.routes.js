/**
 * Storage & File Explorer Routes (CEE)
 * REST route declarations for /api/v1/storage/*
 * Raspberry Pi Task Manager — Communication & Execution Engine
 */

const express = require('express');
const router = express.Router();
const { authenticate, authorize, verifyCsrf, optionalAuthenticate } = require('../middleware/auth.middleware');
const ctrl = require('../controllers/storage.controller');

// ─── File Explorer Routes ───────────────────────────────────────────────────
// Browsing directory contents uses optionalAuthenticate for smooth viewing in development or dashboard
router.get('/files/browse', optionalAuthenticate, ctrl.browseFiles);

// File deletion strictly requires active authentication, delete permission, and CSRF protection
router.delete('/files', authenticate, authorize('storage.delete'), verifyCsrf, ctrl.deleteFile);

// File compression (zip) requires active authentication, write permission, and CSRF protection
router.post('/files/zip', authenticate, authorize('storage.write'), verifyCsrf, ctrl.zipFile);

// File extraction (unzip) requires active authentication, write permission, and CSRF protection
router.post('/files/unzip', authenticate, authorize('storage.write'), verifyCsrf, ctrl.unzipFile);

module.exports = router;
