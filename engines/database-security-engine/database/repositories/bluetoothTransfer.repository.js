/**
 * Bluetooth Transfer Repository (DSE)
 * Durable persistence for incoming Bluetooth OBEX file transfers.
 * Raspberry Pi Task Manager — Database & Security Engine
 */

const dbConn = require('../connection');

function mapTransferRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    transferPath: row.transfer_path || null,
    name: row.filename,
    filePath: row.file_path,
    size: Number(row.size_bytes || 0),
    type: row.mime_type || 'application/octet-stream',
    deviceMac: row.device_mac || null,
    deviceName: row.device_name || null,
    status: row.status,
    error: row.error || null,
    createdAt: row.created_at,
    completedAt: row.completed_at || null,
  };
}

class BluetoothTransferRepository {
  upsertTransfer(data) {
    const now = new Date().toISOString();
    const existing = this.getById(data.id);
    if (existing) {
      const stmt = dbConn.prepare(`
        UPDATE bluetooth_transfers
        SET status = ?, file_path = ?, size_bytes = ?, error = ?, completed_at = ?
        WHERE id = ?
      `);
      stmt.run(
        data.status || existing.status,
        data.filePath || existing.filePath,
        data.size !== undefined ? data.size : existing.size,
        data.error !== undefined ? data.error : existing.error,
        data.completedAt !== undefined ? data.completedAt : existing.completedAt,
        data.id
      );
      return this.getById(data.id);
    }

    const stmt = dbConn.prepare(`
      INSERT INTO bluetooth_transfers (
        id, transfer_path, filename, file_path, size_bytes, mime_type,
        device_mac, device_name, status, error, created_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      data.id,
      data.transferPath || null,
      data.name,
      data.filePath,
      data.size || 0,
      data.type || null,
      data.deviceMac || null,
      data.deviceName || null,
      data.status || 'pending',
      data.error || null,
      data.createdAt || now,
      data.completedAt || null
    );
    return this.getById(data.id);
  }

  getById(id) {
    const stmt = dbConn.prepare('SELECT * FROM bluetooth_transfers WHERE id = ?');
    return mapTransferRow(stmt.get(id));
  }

  getLatestByPath(filePath) {
    const stmt = dbConn.prepare(`
      SELECT * FROM bluetooth_transfers
      WHERE file_path = ?
      ORDER BY created_at DESC
      LIMIT 1
    `);
    return mapTransferRow(stmt.get(filePath));
  }

  listTransfers(limit = 50) {
    const stmt = dbConn.prepare(`
      SELECT * FROM bluetooth_transfers
      ORDER BY created_at DESC
      LIMIT ?
    `);
    return stmt.all(limit).map(mapTransferRow);
  }
}

module.exports = new BluetoothTransferRepository();
