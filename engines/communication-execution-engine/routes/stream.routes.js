/**
 * Stream Routes
 * Real-time Server-Sent Events (SSE) connections for dashboard updates.
 * Raspberry Pi Task Manager — Communication & Execution Engine
 */

const express = require('express');
const router = express.Router();

const streamController = require('../controllers/stream.controller');
const { authenticate, authenticateStream, authorize } = require('../middleware/auth.middleware');

// GET /api/v1/stream/metrics - Real-time system performance SSE stream
router.get('/metrics', authenticateStream, authorize('system.read'), (req, res) => {
  streamController.streamMetrics(req, res);
});

// GET /api/v1/stream/processes - Real-time process monitoring SSE stream
router.get('/processes', authenticateStream, authorize('process.read'), (req, res) => {
  streamController.streamProcesses(req, res);
});

// GET /api/v1/stream/runs - Real-time owner-scoped scheduled runs SSE stream
router.get('/runs', authenticateStream, authorize('process.read'), (req, res) => {
  streamController.streamRuns(req, res);
});

// GET /api/v1/stream/status - SSE stream status
router.get('/status', authenticate, authorize('system.read'), (req, res) => {
  streamController.getStatus(req, res);
});

module.exports = router;
