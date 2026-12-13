-- Migration: 005_run_targets
-- Extend runs table to support server-registered executables alongside Bluetooth script runs
-- Raspberry Pi Task Manager — Database & Security Engine

ALTER TABLE runs ADD COLUMN target_type TEXT NOT NULL DEFAULT 'script' CHECK(target_type IN ('script','executable'));
ALTER TABLE runs ADD COLUMN executable_id TEXT;
ALTER TABLE runs ADD COLUMN working_directory TEXT;
ALTER TABLE runs ADD COLUMN env_json TEXT;
