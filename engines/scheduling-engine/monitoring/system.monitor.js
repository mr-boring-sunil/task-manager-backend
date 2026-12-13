/**
 * System Telemetry Monitor
 * Aggregates overall system performance metrics with lightweight 500ms caching.
 * Raspberry Pi Task Manager — Scheduling Engine
 */

const os = require('os');
const si = require('systeminformation');
const thermalCollector = require('../collectors/thermal.collector');
const cpuCollector = require('../collectors/cpu.collector');
const memoryCollector = require('../collectors/memory.collector');
const diskCollector = require('../collectors/disk.collector');
const networkCollector = require('../collectors/network.collector');

class SystemMonitor {
  constructor() {
    this.cache = new Map();
    this.cacheTtlMs = 500; // 500ms cache to prevent CPU thrashing on Raspberry Pi 3B
    this.diskCacheTtlMs = 10000; // Disk size changes slowly; cache 10s
    this.historyBuffer = [];
    this.maxHistorySamples = 300; // Up to 5 minutes at 1Hz
    this.samplerTimer = null;
    this.isSampling = false;
  }

  async getCached(key, fetcher, ttlMs = this.cacheTtlMs) {
    const cached = this.cache.get(key);
    const now = Date.now();

    if (cached && now - cached.timestamp < ttlMs) {
      return cached.data;
    }

    const data = await fetcher();
    this.cache.set(key, { timestamp: now, data });
    return data;
  }

  recordHistorySample(overview) {
    if (!overview) return;
    const now = Date.now();
    // Avoid recording duplicate points within 250ms
    const last = this.historyBuffer[this.historyBuffer.length - 1];
    if (last && now - last.timestamp < 250) {
      return;
    }

    this.historyBuffer.push({
      timestamp: now,
      cpu: overview.cpuUtilization ?? 0,
      memory: overview.ramUtilizationPercentage ?? 0,
      temperature: overview.cpuTemperature ?? null,
      networkRxBytesPerSec: Math.max(0, overview.networkRxBytesPerSec ?? 0),
      networkTxBytesPerSec: Math.max(0, overview.networkTxBytesPerSec ?? 0),
    });

    if (this.historyBuffer.length > this.maxHistorySamples) {
      this.historyBuffer.splice(0, this.historyBuffer.length - this.maxHistorySamples);
    }
  }

  getMetricsHistory(windowSeconds = 60) {
    const parsed = Number(windowSeconds);
    const clamped = Number.isFinite(parsed) ? Math.min(300, Math.max(10, parsed)) : 60;
    const cutoff = Date.now() - clamped * 1000;
    return this.historyBuffer.filter((s) => s.timestamp >= cutoff);
  }

  startHistorySampler(intervalMs = 1000) {
    if (this.samplerTimer) return;

    const sampleOnce = async () => {
      if (this.isSampling) return;
      this.isSampling = true;
      try {
        await this.getOverviewMetrics();
      } catch (_) {
        // Ignore transient collector errors during background sampling
      } finally {
        this.isSampling = false;
      }
    };

    sampleOnce();
    this.samplerTimer = setInterval(sampleOnce, intervalMs);
    if (this.samplerTimer.unref) {
      this.samplerTimer.unref();
    }
  }

  stopHistorySampler() {
    if (this.samplerTimer) {
      clearInterval(this.samplerTimer);
      this.samplerTimer = null;
    }
  }

  async getOverviewMetrics() {
    return this.getCached('overview', async () => {
      const [load, mem, fsList, temp, netList] = await Promise.all([
        si.currentLoad(),
        si.mem(),
        this.getCached('fsSize', () => si.fsSize(), this.diskCacheTtlMs),
        thermalCollector.getCpuTemperature(),
        this.getNetworkMetrics().catch(() => []),
      ]);

      const rootFs = (fsList || []).find((f) => f.mount === '/' || f.mount === 'C:') || (fsList && fsList[0]) || {};
      const totalDisk = rootFs.size || 0;
      const usedDisk = rootFs.used || 0;
      const availableDisk = rootFs.available || (totalDisk - usedDisk);
      const diskPercentage = totalDisk > 0 ? Math.round((usedDisk / totalDisk) * 1000) / 10 : 0;

      const totalRam = mem.total || 0;
      const usedRam = mem.active || mem.used || 0;
      const availableRam = mem.available || mem.free || 0;
      const ramPercentage = totalRam > 0 ? Math.round((usedRam / totalRam) * 1000) / 10 : 0;

      // Filter out loopback 'lo' so internal localhost traffic doesn't distort bandwidth
      const nonLoopback = Array.isArray(netList)
        ? netList.filter((n) => n.interface && !n.interface.toLowerCase().startsWith('lo'))
        : [];
      const candidateNets = nonLoopback.length > 0 ? nonLoopback : (Array.isArray(netList) ? netList : []);
      const totalRxRate = candidateNets.reduce((sum, n) => sum + Math.max(0, n.receiveRateBytesPerSec || 0), 0);
      const totalTxRate = candidateNets.reduce((sum, n) => sum + Math.max(0, n.transmitRateBytesPerSec || 0), 0);

      const overview = {
        cpuUtilization: Math.round((load.currentLoad || 0) * 10) / 10,
        totalRam,
        usedRam,
        availableRam,
        ramUtilizationPercentage: ramPercentage,
        diskTotal: totalDisk,
        diskUsed: usedDisk,
        diskAvailable: availableDisk,
        diskUtilizationPercentage: diskPercentage,
        cpuTemperature: temp.celsius,
        cpuTemperatureStatus: temp.status,
        systemUptime: Math.round(os.uptime()),
        networkRxBytesPerSec: totalRxRate,
        networkTxBytesPerSec: totalTxRate,
      };

      this.recordHistorySample(overview);
      return overview;
    });
  }

  async getCpuMetrics() {
    return this.getCached('cpu', () => cpuCollector.getCpuMetrics());
  }

  async getMemoryMetrics() {
    return this.getCached('memory', () => memoryCollector.getMemoryMetrics());
  }

  async getDiskMetrics() {
    return this.getCached('disk', () => diskCollector.getDiskMetrics());
  }

  async getNetworkMetrics() {
    return this.getCached('network', () => networkCollector.getNetworkMetrics());
  }

  async getTemperatureMetrics() {
    return this.getCached('temperature', () => thermalCollector.getCpuTemperature());
  }

  clearCache() {
    this.cache.clear();
  }

  clearHistory() {
    this.historyBuffer = [];
  }
}

module.exports = new SystemMonitor();
