/**
 * Run Routes (CEE)
 * REST endpoints for /api/v1/runs/*
 * Raspberry Pi Task Manager — Communication & Execution Engine
 */

const express = require('express');
const router = express.Router();
const runController = require('../controllers/run.controller');
const { authenticate, authorize, verifyCsrf } = require('../middleware/auth.middleware');
const { mutationRateLimiter } = require('../middleware/rate-limit.middleware');

router.use(authenticate);

router.get('/scheduler-status', authorize('process.read'), (req, res, next) =>
  runController.getSchedulerStatus(req, res, next)
);

router.get('/', authorize('process.read'), (req, res, next) =>
  runController.listRuns(req, res, next)
);

router.post(
  '/',
  verifyCsrf,
  authorize('process.create'),
  mutationRateLimiter,
  (req, res, next) => runController.createRun(req, res, next)
);

router.get('/history', authorize('process.read'), (req, res, next) =>
  runController.history(req, res, next)
);

router.get('/:id', authorize('process.read'), (req, res, next) =>
  runController.getRunDetails(req, res, next)
);

router.post(
  '/:id/stop',
  verifyCsrf,
  authorize('process.create'),
  mutationRateLimiter,
  (req, res, next) => runController.stopRun(req, res, next)
);

router.get('/:id/artifacts', authorize('process.read'), (req, res, next) =>
  runController.listArtifacts(req, res, next)
);

router.post(
  '/:id/artifacts/:filename/send',
  verifyCsrf,
  authorize('bluetooth.connect'),
  mutationRateLimiter,
  (req, res, next) => runController.sendArtifactViaBluetooth(req, res, next)
);

router.delete(
  '/:id/artifacts/:filename',
  verifyCsrf,
  authorize('process.create'),
  mutationRateLimiter,
  (req, res, next) => runController.deleteArtifact(req, res, next)
);

module.exports = router;
