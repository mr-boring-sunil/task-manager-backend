/**
 * Run & Artifact Repository (DSE)
 * SQLite persistence for scheduled script runs and output artifacts.
 * Raspberry Pi Task Manager — Database & Security Engine
 */

const crypto = require('crypto');
const dbConn = require('../connection');

function parseJsonSafe(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

function mapRunRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    ownerId: row.owner_id,
    ownerUsername: row.owner_username,
    targetType: row.target_type || 'script',
    executableId: row.executable_id || null,
    transferId: row.transfer_id,
    sourceFilename: row.source_filename,
    sourcePath: row.source_path,
    stagedPath: row.staged_path,
    outputDir: row.output_dir,
    workingDirectory: row.working_directory || null,
    env: parseJsonSafe(row.env_json, {}),
    cgroupPath: row.cgroup_path,
    interpreter: row.interpreter,
    arguments: parseJsonSafe(row.arguments_json, []),
    policy: row.policy,
    policyOrigin: row.policy_origin,
    pid: row.pid !== null && row.pid !== undefined ? Number(row.pid) : null,
    state: row.state,
    activityStatus: row.activity_status || null,
    stopRequested: Boolean(row.stop_requested),
    exitCode: row.exit_code !== null && row.exit_code !== undefined ? Number(row.exit_code) : null,
    exitSignal: row.exit_signal || null,
    failureReason: row.failure_reason || null,
    kernelVersion: row.kernel_version || null,
    telemetryMode: row.telemetry_mode || null,
    summary: parseJsonSafe(row.summary_json, null),
    createdAt: row.created_at,
    startedAt: row.started_at || null,
    endedAt: row.ended_at || null,
    updatedAt: row.updated_at,
  };
}

function mapArtifactRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    runId: row.run_id,
    filename: row.filename,
    filePath: row.file_path,
    sizeBytes: Number(row.size_bytes || 0),
    btSent: Boolean(row.bt_sent),
    sentToMac: row.sent_to_mac || null,
    sentToName: row.sent_to_name || null,
    sentAt: row.sent_at || null,
    deletedAt: row.deleted_at || null,
    createdAt: row.created_at,
  };
}

class RunRepository {
  createRun(data) {
    const now = new Date().toISOString();
    const stmt = dbConn.prepare(`
      INSERT INTO runs (
        id, owner_id, owner_username, target_type, executable_id, transfer_id,
        source_filename, source_path, staged_path, output_dir, working_directory, env_json,
        cgroup_path, interpreter, arguments_json,
        policy, policy_origin, pid, state, activity_status, stop_requested,
        exit_code, exit_signal, failure_reason, kernel_version, telemetry_mode,
        summary_json, created_at, started_at, ended_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmt.run(
      data.id,
      data.ownerId || null,
      data.ownerUsername,
      data.targetType || 'script',
      data.executableId || null,
      data.transferId || null,
      data.sourceFilename,
      data.sourcePath,
      data.stagedPath,
      data.outputDir,
      data.workingDirectory || null,
      data.env ? JSON.stringify(data.env) : null,
      data.cgroupPath || null,
      data.interpreter,
      JSON.stringify(data.arguments || []),
      data.policy,
      data.policyOrigin,
      data.pid ?? null,
      data.state || 'Starting',
      data.activityStatus || null,
      data.stopRequested ? 1 : 0,
      data.exitCode ?? null,
      data.exitSignal || null,
      data.failureReason || null,
      data.kernelVersion || null,
      data.telemetryMode || null,
      data.summary ? JSON.stringify(data.summary) : null,
      data.createdAt || now,
      data.startedAt || null,
      data.endedAt || null,
      now
    );

    return this.getRunById(data.id);
  }

  getRunById(id) {
    const stmt = dbConn.prepare('SELECT * FROM runs WHERE id = ?');
    return mapRunRow(stmt.get(id));
  }

  listRunsByOwner(ownerUsername, limit = 100) {
    const stmt = dbConn.prepare(`
      SELECT * FROM runs
      WHERE LOWER(owner_username) = LOWER(?)
      ORDER BY created_at DESC
      LIMIT ?
    `);
    return stmt.all(ownerUsername, limit).map(mapRunRow);
  }

  listHistory(owner, { state, cursor }) {
    const rows = dbConn.prepare(`
      SELECT * FROM runs WHERE LOWER(owner_username) = LOWER(@owner)
        AND (@state IS NULL OR state = @state)
        AND (@created IS NULL OR (created_at, id) < (@created, @id))
      ORDER BY created_at DESC, id DESC LIMIT 26
    `).all({ owner, state, created: cursor?.[0] ?? null, id: cursor?.[1] ?? null });
    const last = rows[24];
    return {
      runs: rows.slice(0, 25).map(mapRunRow),
      nextCursor: rows.length > 25
        ? Buffer.from(JSON.stringify([last.created_at, last.id])).toString('base64url')
        : null,
    };
  }

  listActiveRuns(owner = null) {
    const stmt = dbConn.prepare(`
      SELECT * FROM runs
      WHERE state IN ('Starting', 'Running') AND (? IS NULL OR LOWER(owner_username) = LOWER(?))
      ORDER BY created_at ASC
    `);
    return stmt.all(owner, owner).map(mapRunRow);
  }

  listTerminalRuns() {
    return dbConn.prepare(`
      SELECT * FROM runs WHERE state IN ('Completed', 'Failed', 'Stopped') ORDER BY created_at
    `).all().map(mapRunRow);
  }

  updateRun(id, patch = {}) {
    const existing = this.getRunById(id);
    if (!existing) return null;

    const fields = [];
    const values = [];

    const setField = (col, val) => {
      fields.push(`${col} = ?`);
      values.push(val);
    };

    if (patch.cgroupPath !== undefined) setField('cgroup_path', patch.cgroupPath);
    if (patch.outputDir !== undefined) setField('output_dir', patch.outputDir);
    if (patch.pid !== undefined) setField('pid', patch.pid);
    if (patch.state !== undefined) setField('state', patch.state);
    if (patch.activityStatus !== undefined) setField('activity_status', patch.activityStatus);
    if (patch.stopRequested !== undefined) setField('stop_requested', patch.stopRequested ? 1 : 0);
    if (patch.exitCode !== undefined) setField('exit_code', patch.exitCode);
    if (patch.exitSignal !== undefined) setField('exit_signal', patch.exitSignal);
    if (patch.failureReason !== undefined) setField('failure_reason', patch.failureReason);
    if (patch.kernelVersion !== undefined) setField('kernel_version', patch.kernelVersion);
    if (patch.telemetryMode !== undefined) setField('telemetry_mode', patch.telemetryMode);
    if (patch.summary !== undefined) setField('summary_json', patch.summary ? JSON.stringify(patch.summary) : null);
    if (patch.startedAt !== undefined) setField('started_at', patch.startedAt);
    if (patch.endedAt !== undefined) setField('ended_at', patch.endedAt);

    setField('updated_at', new Date().toISOString());
    values.push(id);

    const stmt = dbConn.prepare(`UPDATE runs SET ${fields.join(', ')} WHERE id = ?`);
    stmt.run(...values);
    return this.getRunById(id);
  }

  upsertArtifact({ runId, filename, filePath, sizeBytes }) {
    const now = new Date().toISOString();
    const existing = this.getArtifact(runId, filename);
    if (existing) {
      const stmt = dbConn.prepare(`
        UPDATE run_artifacts
        SET file_path = ?, size_bytes = ?, deleted_at = NULL
        WHERE run_id = ? AND filename = ?
      `);
      stmt.run(filePath, sizeBytes, runId, filename);
      return this.getArtifact(runId, filename);
    }

    const id = `art_${crypto.randomUUID()}`;
    const stmt = dbConn.prepare(`
      INSERT INTO run_artifacts (id, run_id, filename, file_path, size_bytes, bt_sent, created_at)
      VALUES (?, ?, ?, ?, ?, 0, ?)
    `);
    stmt.run(id, runId, filename, filePath, sizeBytes, now);
    return this.getArtifact(runId, filename);
  }

  getArtifact(runId, filename) {
    const stmt = dbConn.prepare(`
      SELECT * FROM run_artifacts WHERE run_id = ? AND filename = ?
    `);
    return mapArtifactRow(stmt.get(runId, filename));
  }

  listArtifacts(runId) {
    const stmt = dbConn.prepare(`
      SELECT * FROM run_artifacts WHERE run_id = ? ORDER BY filename ASC
    `);
    return stmt.all(runId).map(mapArtifactRow);
  }

  markArtifactSent(runId, filename, { mac, deviceName }) {
    const now = new Date().toISOString();
    const stmt = dbConn.prepare(`
      UPDATE run_artifacts
      SET bt_sent = 1, sent_to_mac = ?, sent_to_name = ?, sent_at = ?
      WHERE run_id = ? AND filename = ?
    `);
    stmt.run(mac || null, deviceName || null, now, runId, filename);
    return this.getArtifact(runId, filename);
  }

  markArtifactDeleted(runId, filename) {
    const now = new Date().toISOString();
    const stmt = dbConn.prepare(`
      UPDATE run_artifacts
      SET deleted_at = ?
      WHERE run_id = ? AND filename = ?
    `);
    stmt.run(now, runId, filename);
    return this.getArtifact(runId, filename);
  }
}

module.exports = new RunRepository();
