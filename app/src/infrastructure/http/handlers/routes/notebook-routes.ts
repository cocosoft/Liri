/**
 * notebook-routes.ts — 笔记 / notebook 轻量 HTTP API
 */
import type http from 'http';
import {
  handleCreateNotebook,
  handleDeleteNotebook,
  handleGetNotebook,
  handleListNotebooks,
  handleOpenMarkdown,
  handleUpdateNotebook,
} from '../notebook-handlers';

export async function dispatchNotebookRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: string
): Promise<boolean> {
  const method = req.method || 'GET';
  if (method === 'GET' && url === '/v1/notebooks') {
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
