/**
 * CORS Origin Policy Helper
 * Validates browser Origin headers for both Express REST routes and SSE streams.
 * Raspberry Pi Task Manager — Unified Backend
 */

const serverConfig = require('./server.config');

const LOCAL_OR_LAN_ORIGIN_REGEX =
  /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|task-manager(?:\.local)?|raspberrypi(?:\.local)?|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3})(?::\d{1,5})?$/i;

const normalizeOrigin = (origin) => String(origin || '').trim().replace(/\/+$/, '');

/**
 * Determine whether an incoming Origin header is permitted for credentialed CORS.
 * @param {string|undefined} origin
 * @returns {boolean}
 */
const isOriginAllowed = (origin) => {
  if (!origin || typeof origin !== 'string') return false;
  const normalized = normalizeOrigin(origin);

  const configured = (serverConfig.corsOrigin || '*').trim();
  if (configured && configured !== '*') {
    const allowedList = configured
      .split(',')
      .map((o) => normalizeOrigin(o))
      .filter(Boolean);
    return allowedList.includes(normalized);
  }

  // When CORS_ORIGIN is '*' or unset:
  // In non-production tests/dev, allow local/LAN origins (and test origins);
  // in production, strictly restrict to local/LAN origins rather than reflecting arbitrary public sites.
  if (LOCAL_OR_LAN_ORIGIN_REGEX.test(normalized)) {
    return true;
  }

  return serverConfig.isTest;
};

/**
 * Return the validated origin string to echo in Access-Control-Allow-Origin, or null.
 * @param {string|undefined} origin
 * @returns {string|null}
 */
const getAllowedCorsOrigin = (origin) => {
  if (!origin) return null;
  return isOriginAllowed(origin) ? normalizeOrigin(origin) : null;
};

module.exports = {
  isOriginAllowed,
  getAllowedCorsOrigin,
};
