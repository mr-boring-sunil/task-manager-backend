/**
 * Database & Security Engine Adapter (CEE -> DSE)
 * Inter-engine communication adapter calling DSE with mandatory interaction logging.
 * Raspberry Pi Task Manager — Communication & Execution Engine
 */

const interactionLogger = require('../../../shared/logger/interactionLogger');
const defaultDse = require('../../database-security-engine');

class SecurityAdapter {
  constructor(dseInstance = defaultDse) {
    this.dse = dseInstance;
  }

  setEngine(dseInstance) {
    this.dse = dseInstance;
  }

  async login(username, password, meta = {}, requestId = null) {
    return interactionLogger.execute('CEE', 'DSE', 'login', async () => {
      return this.dse.login(username, password, meta);
    }, requestId);
  }

  async validateSession(token, requestId = null) {
    return interactionLogger.execute('CEE', 'DSE', 'validateSession', async () => {
      return this.dse.validateSession(token);
    }, requestId);
  }

  async logout(token, meta = {}, requestId = null) {
    return interactionLogger.execute('CEE', 'DSE', 'logout', async () => {
      return this.dse.logout(token, meta);
    }, requestId);
  }

  createStreamTicket(user) {
    return this.dse.createStreamTicket(user);
  }

  consumeStreamTicket(ticket) {
    return this.dse.consumeStreamTicket(ticket);
  }

  isSessionActive(sessionId) {
    if (typeof this.dse.isSessionActive === 'function') {
      return this.dse.isSessionActive(sessionId);
    }
    return true;
  }

  getPermissionsForRole(role) {
    return this.dse.getPermissionsForRole(role);
  }

  async authenticateUser(credentialsOrReq, requestId = null) {
    return interactionLogger.execute('CEE', 'DSE', 'authenticateUser', async () => {
      return this.dse.authenticateUser(credentialsOrReq);
    }, requestId);
  }

  async authorizeAction(user, action, resource = null, requestId = null) {
    return interactionLogger.execute('CEE', 'DSE', 'authorizeAction', async () => {
      return this.dse.authorizeAction(user, action, resource);
    }, requestId);
  }

  async recordAuditEvent(event, requestId = null) {
    return interactionLogger.execute('CEE', 'DSE', 'recordAuditEvent', async () => {
      return this.dse.recordAuditEvent(event);
    }, requestId);
  }

  async recordBluetoothEvent(event, requestId = null) {
    return interactionLogger.execute('CEE', 'DSE', 'recordBluetoothEvent', async () => {
      return this.dse.recordBluetoothEvent(event);
    }, requestId);
  }

  getBluetoothTransferById(id) {
    return typeof this.dse.getBluetoothTransferById === 'function' ? this.dse.getBluetoothTransferById(id) : null;
  }

  listBluetoothTransfers(limit = 50) {
    return typeof this.dse.listBluetoothTransfers === 'function' ? this.dse.listBluetoothTransfers(limit) : [];
  }

  createRun(data) {
    return this.dse.createRun(data);
  }

  getRunById(id) {
    return this.dse.getRunById(id);
  }

  listRunsByOwner(ownerUsername, limit = 100) {
    return this.dse.listRunsByOwner(ownerUsername, limit);
  }

  listHistory(owner, options) {
    return this.dse.listHistory(owner, options);
  }

  listActiveRuns(owner) {
    return this.dse.listActiveRuns(owner);
  }

  updateRun(id, patch) {
    return this.dse.updateRun(id, patch);
  }

  upsertRunArtifact(data) {
    return this.dse.upsertRunArtifact(data);
  }

  getRunArtifact(runId, filename) {
    return this.dse.getRunArtifact(runId, filename);
  }

  listRunArtifacts(runId) {
    return this.dse.listRunArtifacts(runId);
  }

  markRunArtifactSent(runId, filename, meta) {
    return this.dse.markRunArtifactSent(runId, filename, meta);
  }

  markRunArtifactDeleted(runId, filename) {
    return this.dse.markRunArtifactDeleted(runId, filename);
  }
}

module.exports = new SecurityAdapter();
