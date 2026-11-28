/**
 * Bluetooth Connection Repository (DSE)
 * SQL query encapsulation for bluetooth_connections table.
 * Raspberry Pi Task Manager — Database & Security Engine
 */

const dbConn = require('../connection');
const { dseLogger } = require('../../../../shared/logger/engineLogger');

class BluetoothRepository {
  /**
   * Record a bluetooth action event.
   * @param {object} data
   */
  record(data) {
    const {
      id,
      userId,
      username,
      deviceMac,
      deviceName,
      action,
      status,
      ipAddress,
      requestId,
      details,
    } = data;

    const detailsStr = details ? JSON.stringify(details) : null;

    const stmt = dbConn.prepare(`
      INSERT INTO bluetooth_connections
        (id, user_id, username, device_mac, device_name, action, status, ip_address, request_id, details)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
      id,
      userId || null,
      username || 'unknown',
      deviceMac || 'unknown',
      deviceName || null,
      action,
      status,
      ipAddress || 'unknown',
      requestId || null,
      detailsStr
    );

    dseLogger.debug('[BT Repository] recorded', { id, action, status, deviceMac });
    return { id };
  }

  /**
   * Get recent bluetooth events for a specific user.
   * @param {string} userId
   * @param {number} limit
   */
  getByUser(userId, limit = 50) {
    const stmt = dbConn.prepare(`
      SELECT * FROM bluetooth_connections
      WHERE user_id = ?
      ORDER BY created_at DESC
      LIMIT ?
    `);
    return stmt.all(userId, limit);
  }

  /**
   * Get recent bluetooth events for a specific MAC address.
   * @param {string} mac
   * @param {number} limit
   */
  getByMac(mac, limit = 50) {
    const stmt = dbConn.prepare(`
      SELECT * FROM bluetooth_connections
      WHERE device_mac = ?
      ORDER BY created_at DESC
      LIMIT ?
    `);
    return stmt.all(mac.toUpperCase(), limit);
  }

  /**
   * Get all recent bluetooth events (admin view).
   * @param {number} limit
   */
  getAll(limit = 100) {
    const stmt = dbConn.prepare(`
      SELECT * FROM bluetooth_connections
      ORDER BY created_at DESC
      LIMIT ?
    `);
    return stmt.all(limit);
  }
}

module.exports = new BluetoothRepository();
