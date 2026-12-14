/**
 * Express Application Gateway
 * Orchestrates middleware, CEE routes, Swagger UI, and error handling.
 * Raspberry Pi Task Manager — Unified Backend
 */

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const fs = require('fs');
const os = require('os');
const path = require('path');
const swaggerUi = require('swagger-ui-express');
const YAML = require('yamljs');

const resolveNodeId = () => {
  try {
    if (process.platform === 'linux' && fs.existsSync('/etc/machine-id')) {
      const id = fs.readFileSync('/etc/machine-id', 'utf8').trim();
      if (id) return id;
    }
  } catch (_) {}
  return os.hostname();
};

const NODE_ID = resolveNodeId();

const serverConfig = require('./config/server.config');
const { isOriginAllowed } = require('./config/cors.config');
const { generalRateLimiter } = require('./engines/communication-execution-engine/middleware/rate-limit.middleware');
const { notFoundHandler, errorHandler } = require('./engines/communication-execution-engine/middleware/error.middleware');
const { parseCookies } = require('./engines/communication-execution-engine/middleware/auth.middleware');
const { sendSuccess } = require('./engines/communication-execution-engine/utils/response');

// Import CEE routes
const authRoutes = require('./engines/communication-execution-engine/routes/auth.routes');
const processRoutes = require('./engines/communication-execution-engine/routes/process.routes');
const metricsRoutes = require('./engines/communication-execution-engine/routes/metrics.routes');
const streamRoutes = require('./engines/communication-execution-engine/routes/stream.routes');
const bluetoothRoutes = require('./engines/communication-execution-engine/routes/bluetooth.routes');
const storageRoutes = require('./engines/communication-execution-engine/routes/storage.routes');
const runRoutes = require('./engines/communication-execution-engine/routes/run.routes');

const createApp = () => {
  const app = express();

  // Trust proxy for accurate client IP behind reverse proxy / Nginx
  app.set('trust proxy', 1);

  // Security Headers
  app.use(
    helmet({
      contentSecurityPolicy: false, // Permissive for Swagger UI
      crossOriginEmbedderPolicy: false,
    })
  );

  // Cross-Origin Resource Sharing with credentials support
  app.use(
    cors({
      origin: (origin, callback) => {
        // Allow requests with no origin (e.g. curl, test suites, same-origin)
        if (!origin) return callback(null, true);
        if (isOriginAllowed(origin)) {
          return callback(null, origin);
        }
        return callback(null, false);
      },
      credentials: true,
      methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'x-api-key', 'x-csrf-token', 'x-request-id', 'x-session-token'],
    })
  );

  // Parse Cookie Headers into req.cookies
  app.use((req, res, next) => {
    if (!req.cookies && req.headers.cookie) {
      req.cookies = parseCookies(req.headers.cookie);
    } else if (!req.cookies) {
      req.cookies = {};
    }
    next();
  });

  // Request Body Parsing with strict size limits
  app.use(express.json({ limit: '100kb' }));
  app.use(express.urlencoded({ extended: false, limit: '100kb' }));

  // Apply General Rate Limiting to all /api endpoints
  app.use('/api', generalRateLimiter);

  // Health Check Endpoint
  app.get('/health', (req, res) => {
    return sendSuccess(
      res,
      {
        status: 'healthy',
        uptime: process.uptime(),
        hostname: os.hostname(),
        nodeId: NODE_ID,
      },
      'Engine healthy'
    );
  });

  // Swagger OpenAPI Documentation UI (disabled in production unless explicitly enabled)
  if (!serverConfig.isProduction || process.env.ENABLE_API_DOCS === 'true') {
    try {
      const openapiPath = path.join(__dirname, 'engines', 'communication-execution-engine', 'docs', 'openapi.yaml');
      const swaggerDocument = YAML.load(openapiPath);
      app.use('/api/docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));
    } catch (err) {
      console.warn(`[SWAGGER] Could not load openapi.yaml: ${err.message}`);
    }
  }

  // Mount API v1 Routes
  app.use('/api/v1/auth', authRoutes);
  app.use('/api/v1/processes', processRoutes);
  app.use('/api/v1/metrics', metricsRoutes);
  app.use('/api/v1/stream', streamRoutes);
  app.use('/api/v1/bluetooth', bluetoothRoutes);
  app.use('/api/v1/storage', storageRoutes);
  app.use('/api/v1/runs', runRoutes);

  // 404 Catch-All Handler
  app.use(notFoundHandler);

  // Centralized Error Handling Middleware
  app.use(errorHandler);

  return app;
};

module.exports = createApp;
