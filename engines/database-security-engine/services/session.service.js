/**
 * Session Management Service
 * Manages cryptographically secure random opaque session tokens,
 * hashed SQLite storage, session expiration, and session revocation.
 * Raspberry Pi Task Manager — Database & Security Engine
 */

const crypto = require('crypto');
const sessionRepo = require('../database/repositories/session.repository');
const userRoleRepo = require('../database/repositories/userRole.repository');
const { dseLogger } = require('../../../shared/logger/engineLogger');
const { UnauthorizedError } = require('../../../shared/errors/AppError');
const { ERROR_CODES } = require('../../../shared/errors/errorCodes');

class SessionService {
  constructor() {
    // Configurable session lifetime (defaults to 3600 seconds / 1 hour)
    this.sessionLifetimeSeconds = parseInt(process.env.SESSION_EXPIRATION_SECONDS, 10) || 3600;
    this.streamTicketTtlMs = 30 * 1000;
    this.streamTickets = new Map();

    const cleanupTimer = setInterval(() => {
      this.cleanupExpiredSessions();
      this.cleanupExpiredStreamTickets();
    }, 10 * 60 * 1000);
    if (cleanupTimer.unref) {
      cleanupTimer.unref();
    }
  }

  /**
   * Hash a raw session token using SHA-256
   * Server strictly stores only the hash, never the plaintext token.
   * @param {string} token
   * @returns {string} hex hash
   */
  hashToken(token) {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  /**
   * Create a new secure authenticated application session
   * @param {string} username - Authenticated Linux username
   * @param {object} [meta] - Client metadata { ip, userAgent }
   * @returns {Promise<{ token: string, csrfToken: string, session: object }>}
   */
  async createSession(username, meta = {}) {
    dseLogger.info('[DSE] Session creation invoked');

    // Generate cryptographically secure random opaque tokens
    const rawToken = crypto.randomBytes(32).toString('hex');
    const csrfToken = crypto.randomBytes(24).toString('hex');
    const tokenHash = this.hashToken(rawToken);

    // Determine application role for the Linux account
    const role = userRoleRepo.getRoleForUsername(username);

    const sessionId = `sess_${crypto.randomBytes(12).toString('hex')}`;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + this.sessionLifetimeSeconds * 1000);

    const sessionRecord = {
      id: sessionId,
      session_token_hash: tokenHash,
      username,
      role,
      csrf_token: csrfToken,
      created_at: now.toISOString(),
      expires_at: expiresAt.toISOString(),
      last_activity_at: now.toISOString(),
      is_revoked: 0,
      ip_address: meta.ip || null,
      user_agent: meta.userAgent || null,
    };

    sessionRepo.create(sessionRecord);
    dseLogger.info(`[DSE] Session created for user '${username}' (role: ${role})`);

    return {
      token: rawToken,
      csrfToken,
      session: {
        id: sessionId,
        username,
        role,
        expiresIn: this.sessionLifetimeSeconds,
        expiresAt: expiresAt.toISOString(),
      },
    };
  }

  /**
   * Validate session token from cookie/header
   * @param {string} rawToken
   * @returns {Promise<object>} Authenticated session user context
   */
  async validateSession(rawToken) {
    if (!rawToken || typeof rawToken !== 'string') {
      throw new UnauthorizedError('Session token is missing', ERROR_CODES.UNAUTHORIZED);
    }

    const tokenHash = this.hashToken(rawToken);
    const session = sessionRepo.findByTokenHash(tokenHash);

    if (!session) {
      throw new UnauthorizedError('Session not found or invalid', ERROR_CODES.UNAUTHORIZED);
    }

    if (session.is_revoked === 1) {
      dseLogger.warn(`[DSE] Attempted use of revoked session ${session.id} by ${session.username}`);
      throw new UnauthorizedError('Session has been revoked', ERROR_CODES.UNAUTHORIZED);
    }

    const now = Date.now();
    const expiryTime = new Date(session.expires_at).getTime();

    if (expiryTime <= now) {
      dseLogger.warn(`[DSE] Session ${session.id} for user ${session.username} has expired`);
      throw new UnauthorizedError('Session has expired', ERROR_CODES.UNAUTHORIZED);
    }

    // Refresh last activity timestamp
    sessionRepo.updateLastActivity(session.id);

    return {
      id: session.id,
      username: session.username,
      role: session.role,
      csrfToken: session.csrf_token,
      expiresAt: session.expires_at,
      expiresIn: Math.max(0, Math.floor((expiryTime - now) / 1000)),
    };
  }

  /**
   * Check whether a persisted session ID is still active (not expired or revoked)
   * @param {string} sessionId
   * @returns {boolean}
   */
  isSessionActive(sessionId) {
    if (!sessionId || typeof sessionId !== 'string') return false;
    try {
      const session = sessionRepo.findById(sessionId);
      if (!session || session.is_revoked === 1) return false;
      return new Date(session.expires_at).getTime() > Date.now();
    } catch (_) {
      return false;
    }
  }

  /**
   * Resolve session ID from raw token without throwing
   * @param {string} rawToken
   * @returns {string|null}
   */
  getSessionIdByToken(rawToken) {
    if (!rawToken || typeof rawToken !== 'string') return null;
    try {
      const session = sessionRepo.findByTokenHash(this.hashToken(rawToken));
      return session ? session.id : null;
    } catch (_) {
      return null;
    }
  }

  /**
   * Issue a short-lived, single-use SSE stream ticket bound to an authenticated user
   * @param {object} user
   * @returns {{ ticket: string, expiresIn: number }}
   */
  createStreamTicket(user) {
    if (!user || !user.username) {
      throw new UnauthorizedError('Authenticated user required for stream ticket', ERROR_CODES.UNAUTHORIZED);
    }

    this.cleanupExpiredStreamTickets();

    const rawTicket = crypto.randomBytes(32).toString('hex');
    const ticketHash = this.hashToken(rawTicket);
    const expiresAtMs = Date.now() + this.streamTicketTtlMs;

    this.streamTickets.set(ticketHash, {
      id: user.id,
      username: user.username,
      role: user.role,
      authMethod: user.authMethod,
      expiresAt: user.expiresAt || null,
      ticketExpiresAtMs: expiresAtMs,
    });

    return {
      ticket: rawTicket,
      expiresIn: Math.floor(this.streamTicketTtlMs / 1000),
    };
  }

  /**
   * Consume a single-use SSE stream ticket
   * @param {string} rawTicket
   * @returns {object}
   */
  consumeStreamTicket(rawTicket) {
    if (!rawTicket || typeof rawTicket !== 'string' || !/^[0-9a-f]{64}$/i.test(rawTicket.trim())) {
      throw new UnauthorizedError('Invalid or missing stream ticket', ERROR_CODES.UNAUTHORIZED);
    }

    const ticketHash = this.hashToken(rawTicket.trim());
    const entry = this.streamTickets.get(ticketHash);
    this.streamTickets.delete(ticketHash); // Single-use

    if (!entry || entry.ticketExpiresAtMs <= Date.now()) {
      throw new UnauthorizedError('Stream ticket is invalid or expired', ERROR_CODES.UNAUTHORIZED);
    }

    if (entry.authMethod === 'session' && !this.isSessionActive(entry.id)) {
      throw new UnauthorizedError('Session has expired or been revoked', ERROR_CODES.UNAUTHORIZED);
    }

    return {
      id: entry.id,
      username: entry.username,
      role: entry.role,
      authMethod: entry.authMethod,
      authSource: 'ticket',
      expiresAt: entry.expiresAt,
    };
  }

  /**
   * Revoke any outstanding stream tickets belonging to a session ID
   * @param {string} sessionId
   */
  revokeTicketsForSession(sessionId) {
    if (!sessionId) return;
    for (const [hash, entry] of this.streamTickets.entries()) {
      if (entry.id === sessionId) {
        this.streamTickets.delete(hash);
      }
    }
  }

  /**
   * Purge expired stream tickets from memory
   */
  cleanupExpiredStreamTickets() {
    const now = Date.now();
    for (const [hash, entry] of this.streamTickets.entries()) {
      if (entry.ticketExpiresAtMs <= now) {
        this.streamTickets.delete(hash);
      }
    }
  }

  /**
   * Revoke an active session (logout)
   * @param {string} rawToken
   */
  async revokeSession(rawToken) {
    if (!rawToken) return false;
    try {
      const tokenHash = this.hashToken(rawToken);
      const session = sessionRepo.findByTokenHash(tokenHash);
      if (session) {
        sessionRepo.revokeById(session.id);
        this.revokeTicketsForSession(session.id);
        dseLogger.info(`[DSE] Session ${session.id} revoked for user '${session.username}'`);
        return true;
      }
    } catch (err) {
      dseLogger.warn('[DSE] Error revoking session:', err.message);
    }
    return false;
  }

  /**
   * Revoke all sessions for a user
   * @param {string} username
   */
  async revokeUserSessions(username) {
    return sessionRepo.revokeByUsername(username);
  }

  /**
   * Periodic or on-demand session cleanup
   */
  cleanupExpiredSessions() {
    return sessionRepo.deleteExpired();
  }
}

module.exports = new SessionService();
