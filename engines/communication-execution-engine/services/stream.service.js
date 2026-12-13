/**
 * Real-Time Communication Manager (Server-Sent Events)
 * Manages SSE connections for metrics and process streaming with shared polling loops,
 * heartbeats, and client disconnect cleanup to prevent memory leaks and high CPU usage.
 * Raspberry Pi Task Manager — Communication & Execution Engine
 */

const serverConfig = require('../../../config/server.config');
const { getAllowedCorsOrigin } = require('../../../config/cors.config');
const securityAdapter = require('../adapters/security.adapter');
const metricsService = require('./metrics.service');
const processService = require('./process.service');
const schedulingAdapter = require('../adapters/scheduling.adapter');
const { ceeLogger } = require('../../../shared/logger/engineLogger');

class StreamService {
  constructor() {
    this.channels = {
      metrics: {
        clients: new Set(),
        intervalTimer: null,
        intervalMs: serverConfig.stream.defaultIntervalMs,
        isPolling: false,
      },
      processes: {
        clients: new Set(),
        intervalTimer: null,
        intervalMs: serverConfig.stream.defaultIntervalMs,
        isPolling: false,
      },
      runs: {
        clients: new Set(),
        intervalTimer: null,
        intervalMs: serverConfig.stream.defaultIntervalMs,
        isPolling: false,
      },
    };

    this._unsubscribeRuns = null;
    this.heartbeatTimer = null;
    this.clientIdCounter = 1;

    // Start global heartbeat timer
    this.startHeartbeat();
  }

  bindRunEvents() {
    if (this._unsubscribeRuns) return;
    if (typeof schedulingAdapter.onRunEvent === 'function') {
      this._unsubscribeRuns = schedulingAdapter.onRunEvent((eventType, run) => {
        this.broadcastRunEvent(eventType, run);
      });
    }
  }

  broadcastRunEvent(eventType, run) {
    const channel = this.channels.runs;
    if (!channel || channel.clients.size === 0 || !run) return;
    for (const client of Array.from(channel.clients)) {
      if (!this.isClientSessionValid(client)) {
        this.sendToClient(client, 'error', { code: 'UNAUTHORIZED', message: 'Session expired or revoked' });
        this.removeClient('runs', client);
        continue;
      }
      if (
        client.user &&
        client.user.username &&
        run.ownerUsername &&
        client.user.username.toLowerCase() === run.ownerUsername.toLowerCase()
      ) {
        this.sendToClient(client, eventType, { run });
      }
    }
  }

  /**
   * Register a new client for an SSE channel
   * @param {'metrics'|'processes'} channelName
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   * @param {number} [requestedIntervalMs]
   */
  registerClient(channelName, req, res, requestedIntervalMs = null) {
    const channel = this.channels[channelName];
    if (!channel) {
      throw new Error(`Invalid streaming channel: ${channelName}`);
    }

    const clientId = `client_${this.clientIdCounter++}_${Date.now()}`;

    // Setup SSE Headers with validated CORS origin
    const headers = {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no', // Disable buffering in Nginx if reverse proxied
    };
    const allowedOrigin = getAllowedCorsOrigin(req.headers && req.headers.origin);
    if (allowedOrigin) {
      headers['Access-Control-Allow-Origin'] = allowedOrigin;
      headers['Access-Control-Allow-Credentials'] = 'true';
      headers['Vary'] = 'Origin';
    }

    res.writeHead(200, headers);

    if (res.flushHeaders) {
      res.flushHeaders();
    }

    const client = {
      id: clientId,
      req,
      res,
      user: req.user || null,
      connectedAt: new Date().toISOString(),
      remoteAddress: req.ip || (req.socket && req.socket.remoteAddress) || '127.0.0.1',
    };

    channel.clients.add(client);
    ceeLogger.info(`[SSE] Client ${clientId} connected to channel '${channelName}' (Total: ${channel.clients.size})`);

    // Send initial welcome/connected event
    this.sendToClient(client, 'connected', {
      clientId,
      channel: channelName,
      intervalMs: channel.intervalMs,
      timestamp: new Date().toISOString(),
    });

    // Immediately push initial data packet
    this.dispatchInitialData(channelName, client);

    // If this is the first client, start shared collector loop
    if (channel.clients.size === 1) {
      if (requestedIntervalMs && requestedIntervalMs >= serverConfig.stream.minIntervalMs) {
        channel.intervalMs = requestedIntervalMs;
      }
      this.startSharedLoop(channelName);
    }

    // Handle client disconnect
    const cleanup = () => {
      this.removeClient(channelName, client);
    };

    req.on('close', cleanup);
    req.on('end', cleanup);
    res.on('close', cleanup);
    res.on('error', (err) => {
      ceeLogger.warn(`[SSE] Client ${clientId} connection error: ${err.message}`);
      cleanup();
    });

    return client;
  }

  /**
   * Remove client and stop shared collector if no clients remain
   * @param {'metrics'|'processes'} channelName
   * @param {object} client
   */
  removeClient(channelName, client) {
    const channel = this.channels[channelName];
    if (!channel) return;

    if (channel.clients.has(client)) {
      channel.clients.delete(client);
      ceeLogger.info(`[SSE] Client ${client.id} disconnected from '${channelName}' (Remaining: ${channel.clients.size})`);

      try {
        if (!client.res.writableEnded) {
          client.res.end();
        }
      } catch (e) {
        // Ignored
      }
    }

    // If no active clients remain on channel, stop polling loop to save CPU
    if (channel.clients.size === 0) {
      this.stopSharedLoop(channelName);
    }
  }

  /**
   * Verify whether a connected SSE client's session is still active and unrevoked.
   */
  isClientSessionValid(client) {
    if (!client || !client.user || client.user.authMethod !== 'session') {
      return true;
    }
    if (client.user.expiresAt && new Date(client.user.expiresAt).getTime() <= Date.now()) {
      return false;
    }
    if (client.user.id && !securityAdapter.isSessionActive(client.user.id)) {
      return false;
    }
    return true;
  }

  /**
   * Immediately terminate any active SSE connections belonging to a revoked/logged-out session
   * @param {string} sessionId
   */
  disconnectSession(sessionId) {
    if (!sessionId) return;
    Object.keys(this.channels).forEach((channelName) => {
      const channel = this.channels[channelName];
      for (const client of Array.from(channel.clients)) {
        if (client.user && client.user.id === sessionId) {
          this.sendToClient(client, 'error', { code: 'UNAUTHORIZED', message: 'Session terminated' });
          this.removeClient(channelName, client);
        }
      }
    });
  }

  /**
   * Enforce REST-equivalent per-user process visibility on SSE process payloads
   */
  formatProcessesForClient(result, user) {
    const allProcs = Array.isArray(result && result.processes) ? result.processes : [];
    const limit = 50;

    if (user && user.role !== 'admin' && user.username) {
      const filtered = allProcs.filter(
        (p) => p.username && p.username.toLowerCase() === user.username.toLowerCase()
      );
      const sliced = filtered.slice(0, limit);
      const total = filtered.length;
      const totalPages = Math.ceil(total / limit) || 1;
      const matchedUser =
        Array.isArray(result.users) &&
        result.users.find((u) => u.toLowerCase() === user.username.toLowerCase());

      return {
        processes: sliced,
        pagination: {
          total,
          page: 1,
          limit,
          totalPages,
          hasNextPage: total > limit,
          hasPrevPage: false,
        },
        users: [matchedUser || user.username],
      };
    }

    if (allProcs.length > limit) {
      const total = result.pagination ? result.pagination.total : allProcs.length;
      const totalPages = Math.ceil(total / limit) || 1;
      return {
        ...result,
        processes: allProcs.slice(0, limit),
        pagination: {
          total,
          page: 1,
          limit,
          totalPages,
          hasNextPage: total > limit,
          hasPrevPage: false,
        },
      };
    }

    return result;
  }

  /**
   * Dispatch initial payload immediately upon connection
   */
  async dispatchInitialData(channelName, client) {
    try {
      if (!this.isClientSessionValid(client)) {
        this.sendToClient(client, 'error', { code: 'UNAUTHORIZED', message: 'Session expired or revoked' });
        this.removeClient(channelName, client);
        return;
      }

      if (channelName === 'metrics') {
        const data = await metricsService.getOverview();
        this.sendToClient(client, 'metrics', data);
      } else if (channelName === 'processes') {
        const data = await processService.listProcesses(
          { limit: 50, sortBy: 'cpu', order: 'desc' },
          client.user || null
        );
        this.sendToClient(client, 'processes', data);
      } else if (channelName === 'runs') {
        this.bindRunEvents();
        const runs = client.user && client.user.username
          ? schedulingAdapter.listRuns(client.user, 100)
          : [];
        this.sendToClient(client, 'runs', { runs, count: runs.length });
      }
    } catch (err) {
      this.sendToClient(client, 'error', { message: err.message });
    }
  }

  /**
   * Start shared polling loop for a channel
   * Avoids running multiple timers for multiple clients.
   * @param {'metrics'|'processes'} channelName
   */
  startSharedLoop(channelName) {
    const channel = this.channels[channelName];
    if (!channel || channel.intervalTimer) return;

    ceeLogger.info(`[SSE] Starting shared polling loop for '${channelName}' (${channel.intervalMs}ms)`);

    channel.intervalTimer = setInterval(async () => {
      if (channel.isPolling) return; // Prevent overlapping ticks
      channel.isPolling = true;

      try {
        if (channelName === 'metrics') {
          const metrics = await metricsService.getOverview();
          this.broadcast(channelName, 'metrics', metrics);
        } else if (channelName === 'processes') {
          const result = await processService.listProcesses({ limit: 1000, sortBy: 'cpu', order: 'desc' });
          for (const client of Array.from(channel.clients)) {
            if (!this.isClientSessionValid(client)) {
              this.sendToClient(client, 'error', { code: 'UNAUTHORIZED', message: 'Session expired or revoked' });
              this.removeClient(channelName, client);
              continue;
            }
            const payload = this.formatProcessesForClient(result, client.user);
            if (client.res && !client.res.writableEnded) {
              this.sendToClient(client, 'processes', payload);
            } else {
              this.removeClient(channelName, client);
            }
          }
        } else if (channelName === 'runs') {
          for (const client of Array.from(channel.clients)) {
            if (!this.isClientSessionValid(client)) {
              this.sendToClient(client, 'error', { code: 'UNAUTHORIZED', message: 'Session expired or revoked' });
              this.removeClient(channelName, client);
              continue;
            }
            const runs = client.user && client.user.username
              ? schedulingAdapter.listRuns(client.user, 100)
              : [];
            if (client.res && !client.res.writableEnded) {
              this.sendToClient(client, 'runs', { runs, count: runs.length });
            } else {
              this.removeClient(channelName, client);
            }
          }
        }
      } catch (err) {
        this.broadcast(channelName, 'error', { message: 'Monitoring collection failed: ' + err.message });
      } finally {
        channel.isPolling = false;
      }
    }, channel.intervalMs);

    if (channel.intervalTimer.unref) {
      channel.intervalTimer.unref();
    }
  }

  /**
   * Stop shared polling loop when no clients are listening
   * @param {'metrics'|'processes'} channelName
   */
  stopSharedLoop(channelName) {
    const channel = this.channels[channelName];
    if (!channel) return;

    if (channel.intervalTimer) {
      clearInterval(channel.intervalTimer);
      channel.intervalTimer = null;
      ceeLogger.info(`[SSE] Stopped shared polling loop for '${channelName}' (0 subscribers)`);
    }
  }

  /**
   * Format and send an SSE frame to a single client
   */
  sendToClient(client, event, data) {
    if (!client || !client.res || client.res.writableEnded) return;

    try {
      const payload = JSON.stringify(data);
      client.res.write(`event: ${event}\ndata: ${payload}\n\n`);
    } catch (err) {
      ceeLogger.warn(`[SSE] Failed writing to client ${client.id}: ${err.message}`);
    }
  }

  /**
   * Broadcast an event to all connected clients on a channel
   */
  broadcast(channelName, event, data) {
    const channel = this.channels[channelName];
    if (!channel || channel.clients.size === 0) return;

    const payload = JSON.stringify(data);
    const frame = `event: ${event}\ndata: ${payload}\n\n`;

    for (const client of Array.from(channel.clients)) {
      if (!this.isClientSessionValid(client)) {
        this.sendToClient(client, 'error', { code: 'UNAUTHORIZED', message: 'Session expired or revoked' });
        this.removeClient(channelName, client);
        continue;
      }
      if (client.res && !client.res.writableEnded) {
        try {
          client.res.write(frame);
        } catch (err) {
          this.removeClient(channelName, client);
        }
      } else {
        this.removeClient(channelName, client);
      }
    }
  }

  /**
   * Send heartbeat comments periodically to keep connections alive
   */
  startHeartbeat() {
    if (this.heartbeatTimer) return;

    this.heartbeatTimer = setInterval(() => {
      const ping = `: ping - ${new Date().toISOString()}\n\n`;

      Object.entries(this.channels).forEach(([channelName, channel]) => {
        for (const client of Array.from(channel.clients)) {
          if (!this.isClientSessionValid(client)) {
            this.sendToClient(client, 'error', { code: 'UNAUTHORIZED', message: 'Session expired or revoked' });
            this.removeClient(channelName, client);
            continue;
          }
          if (client.res && !client.res.writableEnded) {
            try {
              client.res.write(ping);
            } catch (err) {
              // Socket might be dead
            }
          }
        }
      });
    }, serverConfig.stream.heartbeatIntervalMs);

    if (this.heartbeatTimer.unref) {
      this.heartbeatTimer.unref();
    }
  }

  /**
   * Get active connection stats
   */
  getStatus() {
    return {
      metricsClientsCount: this.channels.metrics.clients.size,
      processesClientsCount: this.channels.processes.clients.size,
      runsClientsCount: this.channels.runs.clients.size,
      metricsIntervalMs: this.channels.metrics.intervalMs,
      processesIntervalMs: this.channels.processes.intervalMs,
      runsIntervalMs: this.channels.runs.intervalMs,
    };
  }

  /**
   * Close all active SSE connections cleanly (for graceful shutdown)
   */
  closeAll() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    Object.keys(this.channels).forEach((name) => {
      this.stopSharedLoop(name);
      const channel = this.channels[name];
      for (const client of channel.clients) {
        try {
          this.sendToClient(client, 'shutdown', { message: 'Server is shutting down' });
          client.res.end();
        } catch (e) {
          // Ignore
        }
      }
      channel.clients.clear();
    });
  }
}

module.exports = new StreamService();
