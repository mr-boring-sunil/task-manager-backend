/**
 * Bluetooth Collector Unit Tests
 * Raspberry Pi Task Manager — Scheduling Engine
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const bluetoothCollector = require('../../../engines/scheduling-engine/collectors/bluetooth.collector');
const serverConfig = require('../../../config/server.config');

describe('Bluetooth Collector Unit Tests', () => {
  const tempDir = path.join(os.tmpdir(), `tm-bt-collector-${Date.now()}`);
  const origInbox = serverConfig.runs.inboxDir;

  beforeAll(() => {
    fs.mkdirSync(tempDir, { recursive: true });
    serverConfig.runs.inboxDir = tempDir;
  });

  afterAll(() => {
    serverConfig.runs.inboxDir = origInbox;
    bluetoothCollector.setTransferStore(null);
    try {
      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    } catch (_) {}
  });

  test('sendFile rejects 0-byte files before initiating OBEX transfer', async () => {
    const emptyFile = path.join(tempDir, 'empty.jpg');
    fs.writeFileSync(emptyFile, Buffer.alloc(0));

    const res = await bluetoothCollector.sendFile('FC:D9:6B:CE:64:9E', emptyFile, {
      trustedRunArtifact: true,
    });

    expect(res.success).toBe(false);
    expect(res.error).toMatch(/empty \(0-byte\)/i);
  });

  test('getReceivedFiles excludes 0-byte files from incomplete/failed transfers', () => {
    const brokenFile = path.join(tempDir, 'broken.jpg');
    const validFile = path.join(tempDir, 'valid.py');
    fs.writeFileSync(brokenFile, Buffer.alloc(0));
    fs.writeFileSync(validFile, 'print("ok")\n', 'utf8');

    bluetoothCollector.setTransferStore({
      listTransfers: () => [
        {
          id: 'tr_broken',
          name: 'broken.jpg',
          filePath: brokenFile,
          status: 'accepted',
          deviceMac: 'FC:D9:6B:CE:64:9E',
          deviceName: 'Phone',
        },
        {
          id: 'tr_valid',
          name: 'valid.py',
          filePath: validFile,
          status: 'completed',
          deviceMac: 'FC:D9:6B:CE:64:9E',
          deviceName: 'Phone',
        },
      ],
    });

    const files = bluetoothCollector.getReceivedFiles();
    expect(files.some((f) => f.name === 'broken.jpg')).toBe(false);
    const validEntry = files.find((f) => f.name === 'valid.py');
    expect(validEntry).toBeDefined();
    expect(validEntry.eligibleForRun).toBe(true);
  });
});
