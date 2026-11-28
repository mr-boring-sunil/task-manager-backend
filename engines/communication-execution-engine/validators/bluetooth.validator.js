/**
 * Bluetooth Request Validators (CEE)
 * Zero-dependency validators for bluetooth endpoint inputs.
 * Raspberry Pi Task Manager — Communication & Execution Engine
 */

const MAC_PATTERN = /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/;

const macParam = {
  validate(params = {}) {
    const rawMac = typeof params.mac === 'string' ? params.mac.trim() : '';
    if (!rawMac) {
      return {
        error: { details: [{ message: 'MAC address is required' }] },
        value: null,
      };
    }
    if (!MAC_PATTERN.test(rawMac)) {
      return {
        error: {
          details: [
            { message: 'Invalid Bluetooth MAC address format. Expected format: AA:BB:CC:DD:EE:FF' },
          ],
        },
        value: null,
      };
    }
    return { error: null, value: { mac: rawMac.toUpperCase() } };
  },
};

const scanBody = {
  validate(body = {}) {
    const rawDuration = body && body.duration !== undefined ? body.duration : 10;
    const duration = Number(rawDuration);

    if (!Number.isInteger(duration)) {
      return {
        error: { details: [{ message: 'Scan duration must be an integer' }] },
        value: null,
      };
    }
    if (duration < 5) {
      return {
        error: { details: [{ message: 'Scan duration must be at least 5 seconds' }] },
        value: null,
      };
    }
    if (duration > 30) {
      return {
        error: { details: [{ message: 'Scan duration cannot exceed 30 seconds' }] },
        value: null,
      };
    }

    return { error: null, value: { duration } };
  },
};

module.exports = {
  macParam,
  scanBody,
};
