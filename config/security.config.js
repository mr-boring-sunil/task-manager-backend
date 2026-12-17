/**
 * Security Configuration
 * Raspberry Pi Task Manager — Unified Backend
 */

const path = require('path');
const os = require('os');
const crypto = require('crypto');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
require('dotenv').config();

const parseArray = (val, defaultArray) => {
  if (!val) return defaultArray;
  return val.split(',').map((item) => item.trim()).filter(Boolean);
};

const INSECURE_DEFAULT_API_KEY = 'dev-task-manager-key-change-in-production';
const INSECURE_DEFAULT_JWT_SECRET = 'dev_jwt_secret_change_in_production_123456';

const isProduction = process.env.NODE_ENV === 'production';

const resolveApiKey = () => {
  const envKey = process.env.API_KEY ? process.env.API_KEY.trim() : '';
  if (isProduction) {
    if (!envKey || envKey === INSECURE_DEFAULT_API_KEY) {
      return null;
    }
    return envKey;
  }
  return envKey || INSECURE_DEFAULT_API_KEY;
};

const resolveJwtSecret = () => {
  const envSecret = process.env.JWT_SECRET ? process.env.JWT_SECRET.trim() : '';
  if (isProduction) {
    if (!envSecret || envSecret === INSECURE_DEFAULT_JWT_SECRET) {
      return crypto.randomBytes(32).toString('hex');
    }
    return envSecret;
  }
  return envSecret || INSECURE_DEFAULT_JWT_SECRET;
};

const DEFAULT_ALLOWED_EXECUTABLES = [
  'node',
  'python3',
  'python',
  'bash',
  'sh',
  'ls',
  'ping',
  'top',
  'uptime',
  'cat',
  'echo',
  'sleep',
  'raspistill',
  'vcgencmd',
];

module.exports = {
  allowedExecutables: parseArray(process.env.ALLOWED_EXECUTABLES, DEFAULT_ALLOWED_EXECUTABLES),
  allowedWorkingDirs: parseArray(process.env.ALLOWED_WORKING_DIRS, ['/home/pi', '/tmp', '/opt/task-manager']),
  allowedStorageDirs: parseArray(process.env.ALLOWED_STORAGE_DIRS, [os.homedir(), os.tmpdir()]),
  sharedStorageDirs: parseArray(process.env.SHARED_STORAGE_DIRS, []),
  devMode: process.env.SECURITY_DEV_MODE === 'true' && !isProduction,
  apiKey: resolveApiKey(),
  jwtSecret: resolveJwtSecret(),
  jwtExpirationHours: parseInt(process.env.JWT_EXPIRATION_HOURS, 10) || 24,
  saltBytes: 16,
  hashKeyLength: 64,
};
