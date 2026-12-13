/**
 * Authentication Routes
 * Exposes endpoints for PAM login, session validation, user profile, and logout.
 * Raspberry Pi Task Manager — Communication & Execution Engine
 */

const express = require('express');
const router = express.Router();
const authController = require('../controllers/auth.controller');
const { authenticate, optionalAuthenticate, verifyCsrf } = require('../middleware/auth.middleware');
const { loginRateLimiter } = require('../middleware/rate-limit.middleware');

// POST /api/v1/auth/login - Authenticate Linux user and create session
router.post('/login', loginRateLimiter, (req, res, next) => {
  authController.login(req, res, next);
});

// GET /api/v1/auth/session - Validate current session
router.get('/session', authenticate, (req, res, next) => {
  authController.getSession(req, res, next);
});

// GET /api/v1/auth/me - Get current user and permissions
router.get('/me', authenticate, (req, res, next) => {
  authController.getMe(req, res, next);
});

// POST /api/v1/auth/stream-ticket - Issue short-lived single-use SSE ticket
router.post('/stream-ticket', authenticate, verifyCsrf, (req, res, next) => {
  authController.createStreamTicket(req, res, next);
});

// POST /api/v1/auth/logout - Revoke session and clear cookies
router.post('/logout', optionalAuthenticate, verifyCsrf, (req, res, next) => {
  authController.logout(req, res, next);
});

module.exports = router;
