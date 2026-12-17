/**
 * Storage Controller (CEE)
 * Request handlers for storage file browsing and deletion.
 * Raspberry Pi Task Manager — Communication & Execution Engine
 */

const processOrchestrator = require('../orchestrators/process.orchestrator');
const { sendSuccess } = require('../utils/response');
const { BadRequestError } = require('../../../shared/errors/AppError');
const { pipeline } = require('node:stream/promises');
const accountFiles = require('../../scheduling-engine/managers/account-files');

const downloadFile = async (req, res, next) => {
  try {
    if (typeof req.query.path !== 'string' || !req.query.path.trim()) {
      throw new BadRequestError('A file path is required');
    }
    const file = await accountFiles.download(req.user, req.query.path);
    res.attachment(file.name);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', file.size);
    await pipeline(file.stream, res);
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/v1/storage/files/browse
 * Query: ?path=/home/task-manager/Downloads
 * Browses directories and files on the system.
 */
const browseFiles = async (req, res, next) => {
  try {
    const targetPath = typeof req.query.path === 'string' ? req.query.path.trim() : '';
    const result = await processOrchestrator.browseFiles(targetPath, req.user);
    return sendSuccess(res, result, 'Files retrieved');
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE /api/v1/storage/files
 * Body: { path: "/home/task-manager/Downloads/temp.txt" }
 * Or Query: ?path=...
 * Safely deletes a file or directory.
 */
const deleteFile = async (req, res, next) => {
  try {
    const targetPath = (req.body && req.body.path) || req.query.path;
    if (!targetPath || typeof targetPath !== 'string' || !targetPath.trim()) {
      throw new BadRequestError('Path is required to delete a file or directory');
    }
    const result = await processOrchestrator.deleteFile(targetPath.trim(), req.user, req);
    return sendSuccess(res, result, 'File or directory deleted successfully');
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/v1/storage/files/zip
 * Body: { path: "/home/task-manager/Downloads/report.pdf", customName?: "my-report" }
 * Compresses a file or directory into a .zip archive.
 */
const zipFile = async (req, res, next) => {
  try {
    const targetPath = (req.body && req.body.path) || req.query.path;
    if (!targetPath || typeof targetPath !== 'string' || !targetPath.trim()) {
      throw new BadRequestError('Path is required to zip a file or directory');
    }
    const customName = req.body && req.body.customName ? String(req.body.customName).trim() : null;
    const result = await processOrchestrator.zipFile(targetPath.trim(), req.user, req, customName);
    return sendSuccess(res, result, 'File or directory zipped successfully', 201);
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/v1/storage/files/unzip
 * Body: { path: "/home/task-manager/Downloads/archive.zip", destination?: "/custom/dir" }
 * Extracts a .zip archive into a folder.
 */
const unzipFile = async (req, res, next) => {
  try {
    const targetPath = (req.body && req.body.path) || req.query.path;
    if (!targetPath || typeof targetPath !== 'string' || !targetPath.trim()) {
      throw new BadRequestError('Path is required to unzip an archive');
    }
    const destination = req.body && req.body.destination ? String(req.body.destination).trim() : null;
    const result = await processOrchestrator.unzipFile(targetPath.trim(), req.user, req, destination);
    return sendSuccess(res, result, 'Archive extracted successfully', 200);
  } catch (err) {
    next(err);
  }
};

module.exports = {
  downloadFile,
  browseFiles,
  deleteFile,
  zipFile,
  unzipFile,
};
