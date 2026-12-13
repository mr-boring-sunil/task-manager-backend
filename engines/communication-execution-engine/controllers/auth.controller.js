/**
 * Authentication REST Controller
 * Handles user login, session validation, user context, and logout.
 * Raspberry Pi Task Manager — Communication & Execution Engine
 */

const securityAdapter = require('../adapters/security.adapter');
const streamService = require('../services/stream.service');
const { sendSuccess } = require('../utils/response');
const { ceeLogger } = require('../../../shared/logger/engineLogger');
const { HTTP_STATUS, ERROR_CODES } = require('../../../shared/errors/errorCodes');
const { UnauthorizedError } = require('../../../shared/errors/AppError');

const SESSION_COOKIE_NAME = 'taskmgr_session';
const CSRF_COOKIE_NAME = 'taskmgr_csrf';

class AuthController {
  /**
   * POST /api/v1/auth/login
   * Authenticate Linux user credentials and establish session
   */
  async login(req, res, next) {
    try {
      ceeLogger.info('[CEE] Authentication request received');

      const { username, password } = req.body || {};
      const meta = {
        ip: req.ip || (req.socket && req.socket.remoteAddress) || '127.0.0.1',
        userAgent: req.headers['user-agent'] || 'unknown',
        requestId: req.headers['x-request-id'] || null,
      };

      const result = await securityAdapter.login(username, password, meta);
      const isHttps = Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https' || process.env.COOKIE_SECURE === 'true');
      const cookieMaxAgeMs = (result.session.expiresIn || 3600) * 1000;

      // 1. Set HttpOnly session cookie
      res.cookie(SESSION_COOKIE_NAME, result.token, {
        httpOnly: true,
        secure: isHttps,
        sameSite: 'lax',
        path: '/',
        maxAge: cookieMaxAgeMs,
      });

      // 2. Set CSRF token cookie (accessible by client JavaScript for x-csrf-token header)
      res.cookie(CSRF_COOKIE_NAME, result.csrfToken, {
        httpOnly: false,
        secure: isHttps,
        sameSite: 'lax',
        path: '/',
        maxAge: cookieMaxAgeMs,
      });

      // Retrieve permissions for the assigned role
      const permissions = securityAdapter.getPermissionsForRole(result.user.role);

      ceeLogger.info('[CEE] Authentication response returned');

      return sendSuccess(
        res,
        {
          user: {
            username: result.user.username,
            role: result.user.role,
            permissions,
          },
          session: {
            authenticated: true,
            expiresIn: result.session.expiresIn,
            expiresAt: result.session.expiresAt,
          },
          token: result.token,
          csrfToken: result.csrfToken,
        },
        'Authentication successful',
        HTTP_STATUS.OK
      );
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /api/v1/auth/session
   * Validate current session status
   */
  async getSession(req, res, next) {
    try {
      const user = req.user;
      if (!user || user.authMethod !== 'session') {
        throw new UnauthorizedError('No active session', ERROR_CODES.UNAUTHORIZED);
      }

      const permissions = securityAdapter.getPermissionsForRole(user.role);

      return sendSuccess(
        res,
        {
          authenticated: true,
          user: {
            username: user.username,
            role: user.role,
            permissions,
          },
          session: {
            authenticated: true,
            expiresIn: user.expiresIn,
            expiresAt: user.expiresAt,
          },
          csrfToken: user.csrfToken,
        },
        'Session is valid',
        HTTP_STATUS.OK
      );
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /api/v1/auth/me
   * Get current authenticated user details and assigned permissions
   */
  async getMe(req, res, next) {
    try {
      const user = req.user;
      if (!user || user.authMethod !== 'session') {
        throw new UnauthorizedError('No active session', ERROR_CODES.UNAUTHORIZED);
      }

      const permissions = securityAdapter.getPermissionsForRole(user.role);

      return sendSuccess(
        res,
        {
          id: user.id,
          username: user.username,
          role: user.role,
          permissions,
          authMethod: user.authMethod,
        },
        'User profile retrieved',
        HTTP_STATUS.OK
      );
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/v1/auth/stream-ticket
   * Issue a short-lived, single-use SSE stream ticket for authenticated users
   */
  async createStreamTicket(req, res, next) {
    try {
      if (!req.user) {
        throw new UnauthorizedError('Authentication required', ERROR_CODES.UNAUTHORIZED);
      }

      const ticketResult = securityAdapter.createStreamTicket(req.user);
      return sendSuccess(res, ticketResult, 'Stream ticket issued', HTTP_STATUS.OK);
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/v1/auth/logout
   * Terminate and revoke active application session
   */
  async logout(req, res, next) {
    try {
      const cookies = req.cookies || {};
      const tokens = new Set();

      if (cookies[SESSION_COOKIE_NAME]) {
        tokens.add(cookies[SESSION_COOKIE_NAME]);
      }

      if (req.headers) {
        const authHeader = req.headers.authorization || req.headers.Authorization;
        if (authHeader && authHeader.startsWith('Bearer ')) {
          const bearer = authHeader.slice(7).trim();
          if (bearer) tokens.add(bearer);
        }
        if (req.headers['x-session-token']) {
          tokens.add(String(req.headers['x-session-token']).trim());
        }
      }

      const meta = {
        ip: req.ip || (req.socket && req.socket.remoteAddress) || '127.0.0.1',
        userAgent: (req.headers && req.headers['user-agent']) || 'unknown',
      };

      for (const token of tokens) {
        const result = await securityAdapter.logout(token, meta);
        if (result && result.sessionId) {
          streamService.disconnectSession(result.sessionId);
        }
      }

      const isHttps = Boolean(
        req.secure ||
          (req.headers && req.headers['x-forwarded-proto'] === 'https') ||
          process.env.COOKIE_SECURE === 'true'
      );
      const clearOpts = isHttps
        ? { path: '/', httpOnly: true, sameSite: 'lax', secure: true }
        : { path: '/' };

      // Clear session & CSRF cookies
      res.clearCookie(SESSION_COOKIE_NAME, clearOpts);
      res.clearCookie(CSRF_COOKIE_NAME, isHttps ? { path: '/', sameSite: 'lax', secure: true } : { path: '/' });

      return sendSuccess(
        res,
        { authenticated: false },
        'Logout successful',
        HTTP_STATUS.OK
      );
    } catch (err) {
      next(err);
    }
  }
}

module.exports = new AuthController();
