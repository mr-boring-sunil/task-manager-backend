-- Migration: 003_bluetooth
-- Bluetooth connection audit log per user
-- Raspberry Pi Task Manager — Database & Security Engine

CREATE TABLE IF NOT EXISTS bluetooth_connections (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    username TEXT NOT NULL,
    device_mac TEXT NOT NULL,
    device_name TEXT,
    action TEXT NOT NULL CHECK(action IN ('connect','disconnect','pair','unpair','trust','scan','info','list')),
    status TEXT NOT NULL CHECK(status IN ('SUCCESS','FAILURE')),
    ip_address TEXT NOT NULL DEFAULT 'unknown',
    request_id TEXT,
    details TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_bt_conn_user    ON bluetooth_connections(user_id);
CREATE INDEX IF NOT EXISTS idx_bt_conn_mac     ON bluetooth_connections(device_mac);
CREATE INDEX IF NOT EXISTS idx_bt_conn_created ON bluetooth_connections(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bt_conn_action  ON bluetooth_connections(action);
