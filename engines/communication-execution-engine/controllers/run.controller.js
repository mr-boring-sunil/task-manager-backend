/**
 * Run API Controller (CEE)
 * HTTP handlers for /api/v1/runs/* endpoints.
 * Raspberry Pi Task Manager — Communication & Execution Engine
 */

const processOrchestrator = require('../orchestrators/process.orchestrator');
const { sendSuccess } = require('../utils/response');
const { HTTP_STATUS } = require('../../../shared/errors/errorCodes');
const { ValidationError } = require('../../../shared/errors/AppError');

class RunController {
  async getSchedulerStatus(req, res, next) {
    try {
      const status = await processOrchestrator.getSchedulerStatus(req.user);
      return sendSuccess(res, status, 'Scheduler readiness retrieved', HTTP_STATUS.OK);
    } catch (err) {
      next(err);
    }
  }

  async createRun(req, res, next) {
    try {
      const {
        executableId,
        filePath,
        arguments: args,
        policy,
        transferId,
        workingDirectory,
        env,
      } = req.body || {};

      const run = await processOrchestrator.createRun(
        {
          executableId: typeof executableId === 'string' ? executableId.trim() : undefined,
          filePath: typeof filePath === 'string' ? filePath.trim() : undefined,
          arguments: args,
          policy,
          transferId: typeof transferId === 'string' ? transferId.trim() : undefined,
          workingDirectory,
          env,
        },
        req.user,
        req
      );
      return sendSuccess(res, run, 'Run created', HTTP_STATUS.CREATED);
    } catch (err) {
      next(err);
    }
  }

  async listRuns(req, res, next) {
    try {
      const limit = req.query.limit ? parseInt(req.query.limit, 10) : 100;
      const runs = await processOrchestrator.listRuns(req.user, Number.isNaN(limit) ? 100 : limit, { active: req.query.active === "true" });
      return sendSuccess(res, { runs, count: runs.length }, 'Runs retrieved', HTTP_STATUS.OK);
    } catch (err) {
      next(err);
    }
  }

  async history(req, res, next) {
    try {
      const { state = null, cursor: encoded } = req.query;
      if (state !== null && !['Starting', 'Running', 'Completed', 'Failed', 'Stopped'].includes(state)) {
        throw new ValidationError('Invalid run state');
      }
      let cursor;
      if (encoded !== undefined) {
        try {
          if (typeof encoded !== 'string' || encoded.length > 512) throw new Error();
          cursor = JSON.parse(Buffer.from(encoded, 'base64url').toString());
          if (!Array.isArray(cursor) || cursor.length !== 2 ||
              !cursor.every(value => typeof value === 'string' && value.length > 0)) throw new Error();
        } catch {
          throw new ValidationError('Invalid history cursor');
        }
      }
      const page = await processOrchestrator.listRuns(req.user, 25, { history: true, state, cursor });
      return sendSuccess(res, page, 'Run history retrieved', HTTP_STATUS.OK);
    } catch (err) {
      next(err);
    }
  }

  async getRunDetails(req, res, next) {
    try {
      const run = await processOrchestrator.getRunDetails(req.params.id, req.user);
      return sendSuccess(res, run, 'Run details retrieved', HTTP_STATUS.OK);
    } catch (err) {
      next(err);
    }
  }

  async stopRun(req, res, next) {
    try {
      const run = await processOrchestrator.stopRun(req.params.id, req.user, req);
      return sendSuccess(res, run, 'Stop request processed', HTTP_STATUS.OK);
    } catch (err) {
      next(err);
    }
  }

  async listArtifacts(req, res, next) {
    try {
      const artifacts = await processOrchestrator.listRunArtifacts(req.params.id, req.user);
      return sendSuccess(res, { artifacts, count: artifacts.length }, 'Run artifacts retrieved', HTTP_STATUS.OK);
    } catch (err) {
      next(err);
    }
  }

  async sendArtifactViaBluetooth(req, res, next) {
    try {
      const { mac } = req.body || {};
      if (!mac || typeof mac !== 'string') {
        throw new ValidationError("Field 'mac' is required");
      }
      const result = await processOrchestrator.sendRunArtifactViaBluetooth(
        req.params.id,
        req.params.filename,
        mac,
        req.user,
        req
      );
      return sendSuccess(
        res,
        result,
        result.success ? 'Artifact sent via Bluetooth' : (result.error || 'Artifact transfer failed'),
        HTTP_STATUS.OK
      );
    } catch (err) {
      next(err);
    }
  }

  async deleteArtifact(req, res, next) {
    try {
      const result = await processOrchestrator.deleteRunArtifact(
        req.params.id,
        req.params.filename,
        req.user,
        req
      );
      return sendSuccess(res, result, 'Artifact deleted', HTTP_STATUS.OK);
    } catch (err) {
      next(err);
    }
  }
}

module.exports = new RunController();
