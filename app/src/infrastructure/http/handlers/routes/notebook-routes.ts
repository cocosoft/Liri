/**
 * notebook-routes.ts — 笔记 / notebook 轻量 HTTP API
 */
import type http from 'http';
import {
  handleBatchDeleteNotebooks,
  handleCreateNotebook,
  handleDeleteNotebook,
  handleGetNotebook,
  handleGetNotebookDigest,
  handleGetNotebookSettings,
  handleListNotebooks,
  handleListNoteAudit,
  handleListNotebookStats,
  handleListNotebookTrash,
  handleListSnapshots,
  handleMoveNotebook,
  handleOpenMarkdown,
  handlePurgeNotebookTrash,
  handleRenameNotebook,
  handleRestoreNotebookTrash,
  handleRestoreSnapshot,
  handleSearchNotebooks,
  handleUpdateNotebook,
  handleUpdateNotebookSettings,
} from '../notebook-handlers';

async function dispatchNotebookStaticRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  method: string,
  url: string
): Promise<boolean> {
  if (
    method === 'GET' &&
    (url === '/v1/notebooks' || url.startsWith('/v1/notebooks?'))
  ) {
    await handleListNotebooks(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/notebooks') {
    await handleCreateNotebook(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/notebooks/open-md') {
    await handleOpenMarkdown(req, res);
    return true;
  }
  if (method === 'POST' && url === '/v1/notebooks/batch-delete') {
    await handleBatchDeleteNotebooks(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/notebooks/settings') {
    await handleGetNotebookSettings(req, res);
    return true;
  }
  if (method === 'PUT' && url === '/v1/notebooks/settings') {
    await handleUpdateNotebookSettings(req, res);
    return true;
  }
  if (method === 'GET' && url === '/v1/notebooks/stats') {
    await handleListNotebookStats(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/notebooks/digest')) {
    await handleGetNotebookDigest(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/notebooks/audit')) {
    await handleListNoteAudit(req, res, url);
    return true;
  }
  if (method === 'GET' && url === '/v1/notebooks/trash') {
    await handleListNotebookTrash(req, res);
    return true;
  }
  if (method === 'GET' && url.startsWith('/v1/notebooks/search')) {
    await handleSearchNotebooks(req, res, url);
    return true;
  }
  if (method === 'POST' && url === '/v1/notebooks/trash/restore') {
    await handleRestoreNotebookTrash(req, res);
    return true;
  }
  if (method === 'DELETE' && url === '/v1/notebooks/trash') {
    await handlePurgeNotebookTrash(req, res);
    return true;
  }
  const trashDeleteMatch = url.match(/^\/v1\/notebooks\/trash\/([^/]+)$/);
  if (method === 'DELETE' && trashDeleteMatch) {
    await handlePurgeNotebookTrash(
      req,
      res,
      decodeURIComponent(trashDeleteMatch[1])
    );
    return true;
  }
  return false;
}

async function dispatchNotebookActionRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  method: string,
  url: string
): Promise<boolean> {
  const snapshotsMatch = url.match(/^\/v1\/notebooks\/([^/]+)\/snapshots$/);
  if (method === 'GET' && snapshotsMatch) {
    await handleListSnapshots(req, res, decodeURIComponent(snapshotsMatch[1]));
    return true;
  }
  const restoreSnapshotMatch = url.match(
    /^\/v1\/notebooks\/([^/]+)\/snapshots\/([^/]+)\/restore$/
  );
  if (method === 'POST' && restoreSnapshotMatch) {
    await handleRestoreSnapshot(
      req,
      res,
      decodeURIComponent(restoreSnapshotMatch[1]),
      decodeURIComponent(restoreSnapshotMatch[2])
    );
    return true;
  }
  const renameMatch = url.match(/^\/v1\/notebooks\/([^/]+)\/rename$/);
  if (method === 'POST' && renameMatch) {
    await handleRenameNotebook(req, res, decodeURIComponent(renameMatch[1]));
    return true;
  }
  const moveMatch = url.match(/^\/v1\/notebooks\/([^/]+)\/move$/);
  if (method === 'POST' && moveMatch) {
    await handleMoveNotebook(req, res, decodeURIComponent(moveMatch[1]));
    return true;
  }
  return false;
}

export async function dispatchNotebookRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string
): Promise<boolean> {
  const method = req.method || 'GET';
  if (await dispatchNotebookStaticRoutes(req, res, method, url)) {
    return true;
  }
  if (await dispatchNotebookActionRoutes(req, res, method, url)) {
    return true;
  }
  const match = url.match(/^\/v1\/notebooks\/([^/]+)$/);
  if (match) {
    const id = decodeURIComponent(match[1]);
    if (method === 'GET') {
      await handleGetNotebook(req, res, id);
      return true;
    }
    if (method === 'PUT') {
      await handleUpdateNotebook(req, res, id);
      return true;
    }
    if (method === 'DELETE') {
      await handleDeleteNotebook(req, res, id);
      return true;
    }
  }
  return false;
}
