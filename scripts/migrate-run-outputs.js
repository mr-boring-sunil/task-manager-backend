const fs = require('node:fs');
const config = require('../config/database.config');
const connection = require('../engines/database-security-engine/database/connection');
const runStore = require('../engines/database-security-engine/database/repositories/run.repository');
const runManager = require('../engines/scheduling-engine/managers/run.manager');

async function migrate() {
  if (process.platform !== 'linux' || process.env.NODE_ENV === 'test') {
    throw new Error('Run this migration on the Linux backend host');
  }
  if (!fs.existsSync(config.dbPath)) throw new Error('The existing Task Manager database was not found');
  connection.connect();
  try {
    runManager.setStores({ runStore });
    const failed = await runManager.migrateRunOutputs();
    if (failed.length) {
      console.error('Output remains in the original workspace for runs:', failed.join(', '));
      process.exitCode = 1;
    }
  } finally {
    connection.close();
  }
}

migrate().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
