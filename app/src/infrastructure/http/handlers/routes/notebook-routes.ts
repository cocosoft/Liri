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

function matchesPathOrQuery(url: string, path: string): boolean {
  return url === path || url.startsWith(`${path}?`);
}

function decodeRouteSegment(
  segment: string,
  res: http.ServerResponse
): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: { code: 'bad_request', message: 'Invalid URL encoding' },
      })
    );
    return null;
  }
}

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
  if (method === 'GET' && matchesPathOrQuery(url, '/v1/notebooks/digest')) {
    await handleGetNotebookDigest(req, res);
    return true;
  }
  if (method === 'GET' && matchesPathOrQuery(url, '/v1/notebooks/audit')) {
    await handleListNoteAudit(req, res, url);
    return true;
  }
  if (method === 'GET' && url === '/v1/notebooks/trash') {
    await handleListNotebookTrash(req, res);
    return true;
  }
  if (method === 'GET' && matchesPathOrQuery(url, '/v1/notebooks/search')) {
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
    const trashId = decodeRouteSegment(trashDeleteMatch[1], res);
    if (trashId === null) return true;
    await handlePurgeNotebookTrash(req, res, trashId);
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
    const id = decodeRouteSegment(snapshotsMatch[1], res);
    if (id === null) return true;
    await handleListSnapshots(req, res, id);
    return true;
  }
  const restoreSnapshotMatch = url.match(
    /^\/v1\/notebooks\/([^/]+)\/snapshots\/([^/]+)\/restore$/
  );
  if (method === 'POST' && restoreSnapshotMatch) {
    const id = decodeRouteSegment(restoreSnapshotMatch[1], res);
    if (id === null) return true;
    const snapshotId = decodeRouteSegment(restoreSnapshotMatch[2], res);
    if (snapshotId === null) return true;
    await handleRestoreSnapshot(req, res, id, snapshotId);
    return true;
  }
  const renameMatch = url.match(/^\/v1\/notebooks\/([^/]+)\/rename$/);
  if (method === 'POST' && renameMatch) {
    const id = decodeRouteSegment(renameMatch[1], res);
    if (id === null) return true;
    await handleRenameNotebook(req, res, id);
    return true;
  }
  const moveMatch = url.match(/^\/v1\/notebooks\/([^/]+)\/move$/);
  if (method === 'POST' && moveMatch) {
    const id = decodeRouteSegment(moveMatch[1], res);
    if (id === null) return true;
    await handleMoveNotebook(req, res, id);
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
    const id = decodeRouteSegment(match[1], res);
    if (id === null) return true;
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
