import type http from 'http';
import { promises as fs } from 'fs';
import { homedir } from 'os';
import { resolve } from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import {
  discoverExternalSessionJsonlFiles,
  externalImportSourceHash,
  isExternalSessionImported,
  parseExternalSessionJsonl,
} from '@modules/session';
import type { HandlerCtx } from './handler-utils';
import { sendBadRequest } from './session-handlers-utils';
import { sendJsonPayload } from './jsonResponse';
import { readExternalImportLedgerFile } from './session-external-import-handler';
import { resolveExternalImportPath } from './session-import-scope';
import { sendApiError } from './handler-utils';
import { REQUEST_URL_PARSE_BASE } from '@openliri/kernel';

const logger = getLogger('infra:http:session-external-import-discovery');
const MAX_PREVIEW_BYTES = 10 * 1024 * 1024;

function expandRoot(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return resolve(homedir(), trimmed.slice(2));
  }
  return resolve(trimmed);
}

/** GET /v1/sessions/import-external/candidates?root=...&roots=...&limit=... */
export async function handleDiscoverExternalSessions(
  _ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const url = new URL(req.url ?? '/', REQUEST_URL_PARSE_BASE);
    const rawRoots = [
      ...(url.searchParams.get('root') ? [url.searchParams.get('root')!] : []),
      ...(url.searchParams.get('roots') ?? '').split(','),
    ]
      .map((r) => r.trim())
      .filter(Boolean);
    if (rawRoots.length === 0) {
      sendBadRequest(res, '缺少扫描目录参数 root');
      return;
    }
    const roots: string[] = [];
    for (const raw of rawRoots) {
      const expanded = expandRoot(raw);
      const scopedRoot = resolveExternalImportPath(expanded);
      if (!scopedRoot.ok) {
        sendApiError(res, {
          status: scopedRoot.status,
          code: scopedRoot.code,
          message: `扫描目录不在允许范围: ${expanded}`,
        });
        return;
      }
      try {
        const stat = await fs.stat(scopedRoot.path);
        if (!stat.isDirectory()) {
          sendBadRequest(res, `扫描路径不是目录: ${expanded}`);
          return;
        }
        roots.push(scopedRoot.path);
      } catch (err) {
        // @ignore-catch — 已通过 400 响应返回明确错误
        sendBadRequest(
          res,
          `扫描目录不可访问: ${expanded}（${err instanceof Error ? err.message : String(err)}）`
        );
        return;
      }
    }
    const limitRaw = url.searchParams.get('limit');
    let limit = 50;
    if (limitRaw !== null) {
      const parsed = Number.parseInt(limitRaw, 10);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        sendBadRequest(res, 'limit must be a positive integer');
        return;
      }
      limit = Math.min(parsed, 200);
    }
    const discovery = await discoverExternalSessionJsonlFiles({
      roots,
      limit,
    });
    const ledger = await readExternalImportLedgerFile();
    const candidates = [];
    let skippedInvalid = 0;
    let skippedTooLarge = 0;
    for (const file of discovery.files) {
      if (file.size > MAX_PREVIEW_BYTES) {
        skippedTooLarge += 1;
        continue;
      }
      let raw: string;
      try {
        raw = await fs.readFile(file.sourcePath, 'utf8');
      } catch (err) {
        // @ignore-catch — 单文件读失败跳过并计数
        logger.warn('外部会话候选读取失败', {
          sourcePath: file.sourcePath,
          error: err instanceof Error ? err.message : String(err),
        });
        skippedInvalid += 1;
        continue;
      }
      const parsed = parseExternalSessionJsonl(raw);
      if (!parsed.ok || parsed.messages.length === 0) {
        skippedInvalid += 1;
        continue;
      }
      const contentHash = externalImportSourceHash(raw);
      candidates.push({
        sourcePath: file.sourcePath,
        fileName: file.fileName,
        size: file.size,
        mtimeMs: file.mtimeMs,
        contentHash,
        title: parsed.title,
        messageCount: parsed.messages.length,
        skippedLines: parsed.skippedLines,
        alreadyImported: isExternalSessionImported(
          ledger,
          file.sourcePath,
          contentHash
        ),
      });
    }
    sendJsonPayload(
      req,
      res,
      {
        roots,
        candidates,
        scannedFiles: discovery.scannedFiles,
        matchedFiles: discovery.files.length,
        truncated: discovery.truncated,
        skippedInvalid,
        skippedTooLarge,
        errors: discovery.errors,
      },
      200
    );
  } catch (err) {
    logger.warn('外部会话候选扫描失败', {
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_external_import_discover',
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '外部会话候选扫描失败' }));
    }
  }
}
