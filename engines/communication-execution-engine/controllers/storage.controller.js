/**
 * Storage Controller (CEE)
 * Request handlers for storage file browsing and deletion.
 * Raspberry Pi Task Manager — Communication & Execution Engine
 */

const processOrchestrator = require('../orchestrators/process.orchestrator');
const { sendSuccess } = require('../utils/response');
const { BadRequestError } = require('../../../shared/errors/AppError');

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

module.exports = {
  browseFiles,
  deleteFile,
};
