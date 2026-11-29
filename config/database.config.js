/**
 * Database Configuration (SQLite)
 * Raspberry Pi Task Manager — Unified Backend
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
require('dotenv').config();

const defaultDbPath = path.resolve(__dirname, '..', 'data', 'task_manager.db');

const resolveDbPath = () => {
  if (!process.env.DATABASE_FILE) return defaultDbPath;
  if (path.isAbsolute(process.env.DATABASE_FILE)) return process.env.DATABASE_FILE;
  return path.resolve(__dirname, '..', process.env.DATABASE_FILE);
};

module.exports = {
  dbPath: resolveDbPath(),
  walMode: process.env.DATABASE_WAL_MODE !== 'false',
  timeout: 5000,
  initialAdmin: {
    username: process.env.ADMIN_USERNAME || 'admin',
    password: process.env.ADMIN_PASSWORD || 'change_this_admin_password_in_production',
    email: process.env.ADMIN_EMAIL || 'admin@raspberrypi.local',
  },
};
