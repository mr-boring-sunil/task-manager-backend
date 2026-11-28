/**
 * Bluetooth Service (DSE)
 * Business logic for recording and querying bluetooth connection events.
 * Raspberry Pi Task Manager — Database & Security Engine
 */

const { randomUUID } = require('crypto');
const dbConn = require('../database/connection');
const bluetoothRepository = require('../database/repositories/bluetooth.repository');
const auditService = require('../audit/audit.service');
const { dseLogger } = require('../../../shared/logger/engineLogger');

class BluetoothService {
  /**
   * Record a bluetooth action and dual-write to audit_logs for critical actions.
   * @param {object} event
   */
  async recordBluetoothEvent(event) {
    const {
      user,
      action,
      deviceMac,
      deviceName,
      status,
      ipAddress,
      requestId,
      details,
    } = event;

    const id = randomUUID();

    try {
      // Only attach user_id if the user row actually exists in SQLite users table
      let validUserId = null;
      if (user?.id) {
        try {
          const row = dbConn.prepare('SELECT id FROM users WHERE id = ?').get(user.id);
          if (row) validUserId = row.id;
        } catch (_) {}
      }

      // 1. Write to bluetooth_connections table
      bluetoothRepository.record({
        id,
        userId: validUserId,
        username: user?.username || 'unknown',
        deviceMac: deviceMac || 'unknown',
        deviceName: deviceName || null,
        action,
        status,
        ipAddress: ipAddress || 'unknown',
        requestId,
        details,
      });

      // 2. Dual-write critical mutation events to audit_logs
      const criticalActions = ['connect', 'disconnect', 'pair', 'unpair', 'trust'];
      if (criticalActions.includes(action)) {
        await auditService.recordAuditEvent({
          user,
          action: `bluetooth:${action}`,
          resource_type: 'bluetooth_device',
          resource_id: deviceMac || 'unknown',
          status,
          ip_address: ipAddress || 'unknown',
          request_id: requestId,
          details: { deviceMac, deviceName, ...details },
        });
      }

      return { id };
    } catch (err) {
      dseLogger.warn('[BT Service] Failed to record bluetooth event', { error: err.message, action });
      // Non-fatal: audit failure should not block the actual BT operation result
      return { id };
    }
  }

  /**
   * Get bluetooth connection history (admin-level query).
   * @param {object} filters
   */
  getBluetoothConnections(filters = {}) {
    const { userId, mac, limit = 100 } = filters;
    if (mac) return bluetoothRepository.getByMac(mac, limit);
    if (userId) return bluetoothRepository.getByUser(userId, limit);
    return bluetoothRepository.getAll(limit);
  }
}

module.exports = new BluetoothService();
