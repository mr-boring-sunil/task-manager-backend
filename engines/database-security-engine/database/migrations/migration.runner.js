/**
 * Database Migration Runner
 * Applies schema DDL scripts and runs database migrations.
 * Raspberry Pi Task Manager — Database & Security Engine
 */

const fs = require('fs');
const path = require('path');
const dbConn = require('../connection');
const { dseLogger } = require('../../../../shared/logger/engineLogger');

class MigrationRunner {
  /**
   * Run schema initialization and baseline migrations
   */
  async runMigrations() {
    dseLogger.info('Running database migrations...');

    // Ensure connection is established
    dbConn.connect();

    // 1. Create migrations tracking table
    dbConn.exec(`
      CREATE TABLE IF NOT EXISTS _migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);

    // 2. Read and apply schema.sql if not yet applied
    const migrationName = '001_initial_schema';
    const checkStmt = dbConn.prepare('SELECT id FROM _migrations WHERE name = ?');
    const existing = checkStmt.get(migrationName);

    if (!existing) {
      const schemaPath = path.resolve(__dirname, '..', 'schema.sql');
      const schemaSql = fs.readFileSync(schemaPath, 'utf8');

      dbConn.exec(schemaSql);

      const recordStmt = dbConn.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)');
      recordStmt.run(migrationName, new Date().toISOString());

      dseLogger.info(`Applied migration: ${migrationName}`);
    } else {
      dseLogger.debug(`Migration ${migrationName} already applied.`);
    }

    // 3. Apply 002_sessions_and_roles migration if not yet applied
    const migration2Name = '002_sessions_and_roles';
    const existing2 = checkStmt.get(migration2Name);

    if (!existing2) {
      const migration2Path = path.resolve(__dirname, '002_sessions_and_roles.sql');
      if (fs.existsSync(migration2Path)) {
        const migration2Sql = fs.readFileSync(migration2Path, 'utf8');
        dbConn.exec(migration2Sql);
        const recordStmt = dbConn.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)');
        recordStmt.run(migration2Name, new Date().toISOString());
        dseLogger.info(`Applied migration: ${migration2Name}`);
      }
    } else {
      dseLogger.debug(`Migration ${migration2Name} already applied.`);
    }

    // 4. Apply 003_bluetooth migration if not yet applied
    const migration3Name = '003_bluetooth';
    const existing3 = checkStmt.get(migration3Name);

    if (!existing3) {
      const migration3Path = path.resolve(__dirname, '003_bluetooth.sql');
      if (fs.existsSync(migration3Path)) {
        const migration3Sql = fs.readFileSync(migration3Path, 'utf8');
        dbConn.exec(migration3Sql);
        const recordStmt3 = dbConn.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)');
        recordStmt3.run(migration3Name, new Date().toISOString());
        dseLogger.info(`Applied migration: ${migration3Name}`);
      }
    } else {
      dseLogger.debug(`Migration ${migration3Name} already applied.`);
    }

    // 5. Apply 004_runs_and_transfers migration if not yet applied
    const migration4Name = '004_runs_and_transfers';
    const existing4 = checkStmt.get(migration4Name);

    if (!existing4) {
      const migration4Path = path.resolve(__dirname, '004_runs_and_transfers.sql');
      if (fs.existsSync(migration4Path)) {
        const migration4Sql = fs.readFileSync(migration4Path, 'utf8');
        dbConn.exec(migration4Sql);
        const recordStmt4 = dbConn.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)');
        recordStmt4.run(migration4Name, new Date().toISOString());
        dseLogger.info(`Applied migration: ${migration4Name}`);
      }
    } else {
      dseLogger.debug(`Migration ${migration4Name} already applied.`);
    }

    // 6. Apply 005_run_targets migration if not yet applied
    const migration5Name = '005_run_targets';
    const existing5 = checkStmt.get(migration5Name);

    if (!existing5) {
      const migration5Path = path.resolve(__dirname, '005_run_targets.sql');
      if (fs.existsSync(migration5Path)) {
        const migration5Sql = fs.readFileSync(migration5Path, 'utf8');
        dbConn.exec(migration5Sql);
        const recordStmt5 = dbConn.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)');
        recordStmt5.run(migration5Name, new Date().toISOString());
        dseLogger.info(`Applied migration: ${migration5Name}`);
      }
    } else {
      dseLogger.debug(`Migration ${migration5Name} already applied.`);
    }

    return true;
  }
}

module.exports = new MigrationRunner();
