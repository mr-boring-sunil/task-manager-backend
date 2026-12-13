-- Migration: 004_runs_and_transfers
-- Durable Bluetooth transfer tracking, scheduled process runs, and run output artifacts
-- Raspberry Pi Task Manager — Database & Security Engine

CREATE TABLE IF NOT EXISTS bluetooth_transfers (
    id TEXT PRIMARY KEY,
    transfer_path TEXT,
    filename TEXT NOT NULL,
    file_path TEXT NOT NULL,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    mime_type TEXT,
    device_mac TEXT,
    device_name TEXT,
    status TEXT NOT NULL CHECK(status IN ('pending','accepted','rejected','completed','failed','timed_out')),
    error TEXT,
    created_at TEXT NOT NULL,
    completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_bt_transfers_status ON bluetooth_transfers(status);
CREATE INDEX IF NOT EXISTS idx_bt_transfers_created ON bluetooth_transfers(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bt_transfers_path ON bluetooth_transfers(file_path);

CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    owner_id TEXT,
    owner_username TEXT NOT NULL,
    transfer_id TEXT,
    source_filename TEXT NOT NULL,
    source_path TEXT NOT NULL,
    staged_path TEXT NOT NULL,
    output_dir TEXT NOT NULL,
    cgroup_path TEXT,
    interpreter TEXT NOT NULL,
    arguments_json TEXT NOT NULL DEFAULT '[]',
    policy TEXT NOT NULL CHECK(policy IN ('linux-default','fifo','sjf','rr','idle')),
    policy_origin TEXT NOT NULL CHECK(policy_origin IN ('kernel','project-built')),
    pid INTEGER,
    state TEXT NOT NULL CHECK(state IN ('Starting','Running','Completed','Failed','Stopped')),
    activity_status TEXT,
    stop_requested INTEGER NOT NULL DEFAULT 0 CHECK(stop_requested IN (0, 1)),
    exit_code INTEGER,
    exit_signal TEXT,
    failure_reason TEXT,
    kernel_version TEXT,
    telemetry_mode TEXT,
    summary_json TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    ended_at TEXT,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_runs_owner_created ON runs(owner_username, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_state ON runs(state);
CREATE INDEX IF NOT EXISTS idx_runs_policy ON runs(policy);

CREATE TABLE IF NOT EXISTS run_artifacts (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    file_path TEXT NOT NULL,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    bt_sent INTEGER NOT NULL DEFAULT 0 CHECK(bt_sent IN (0, 1)),
    sent_to_mac TEXT,
    sent_to_name TEXT,
    sent_at TEXT,
    deleted_at TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY(run_id) REFERENCES runs(id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_run_artifacts_unique ON run_artifacts(run_id, filename);
CREATE INDEX IF NOT EXISTS idx_run_artifacts_run ON run_artifacts(run_id);
