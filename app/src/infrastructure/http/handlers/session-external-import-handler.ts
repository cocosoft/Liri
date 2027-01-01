import type http from 'http';
import { promises as fs } from 'fs';
import { join } from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { resolveScopedDataDir } from '@openliri/infra/environment';
import { writeFileAtomic } from '@openliri/infra/utils/atomicFileWrite';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';
import {
  buildExternalImportEvents,
  externalImportSourceHash,
  isExternalSessionImported,
  parseExternalSessionJsonl,
  readExternalImportLedger,
  recordExternalSessionImport,
} from '@modules/session';
import type { HandlerCtx } from './handler-utils';
import { sendBadRequest, tryParseJson } from './session-handlers-utils';
import { sendApiError } from './handler-utils';
import { sendJsonPayload } from './jsonResponse';
import { resolveExternalImportPath } from './session-import-scope';

const logger = getLogger('infra:http:session-external-import');
const MAX_IMPORT_BYTES = 10 * 1024 * 1024;

export function getExternalImportLedgerPath(): string {
  return join(resolveScopedDataDir(), 'session-external-import-ledger.json');
}

export async function readExternalImportLedgerFile(): Promise<
  ReturnType<typeof readExternalImportLedger>
> {
  const ledgerPath = getExternalImportLedgerPath();
  try {
    const raw = await fs.readFile(ledgerPath, 'utf8');
    return readExternalImportLedger(JSON.parse(raw));
  } catch (err) {
    // @ignore-catch — ledger 缺失/损坏按空账本处理，重新写入时重建
    logger.warn('外部会话导入 ledger 读取失败，按空账本处理', {
      error: err instanceof Error ? err.message : String(err),
    });
    return readExternalImportLedger(null);
  }
}

async function readLedgerFile(): Promise<
  ReturnType<typeof readExternalImportLedger>
> {
  return readExternalImportLedgerFile();
}

/**
 * POST /v1/sessions/import-external
 * body: { sourcePath?: string; content?: string; title?: string; cwd?: string }
 * 2026-12-25（对标 Codex external-agent-sessions）：解析外部 JSONL 并幂等导入。
 */
let externalImportChain: Promise<void> = Promise.resolve();

async function handleImportExternalSessionUnlocked(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await ctx.readRequestBody(req);
    const data = tryParseJson(body);
    if (!data) {
      sendBadRequest(res, 'invalid JSON body');
      return;
    }
    let sourcePath =
      typeof data.sourcePath === 'string' && data.sourcePath.trim()
        ? data.sourcePath.trim()
        : undefined;
    const inlineContent =
      typeof data.content === 'string' ? data.content : undefined;
    if (!sourcePath && inlineContent === undefined) {
      sendBadRequest(res, 'sourcePath or content is required');
      return;
    }
    let raw: string;
    if (inlineContent !== undefined) {
      raw = inlineContent;
    } else {
      // issue #2862：sourcePath 必须落在当前 principal 允许目录内，realpath 后做 containment；
      // 越界/符号链接逃逸在 stat/readFile 前拒绝。
      const scopedPath = resolveExternalImportPath(sourcePath!);
      if (!scopedPath.ok) {
        sendApiError(res, {
          status: scopedPath.status,
          code: scopedPath.code,
          message: scopedPath.message,
        });
        return;
      }
      sourcePath = scopedPath.path;
      // issue #2129：读取前先校验路径/文件类型/大小，避免先 readFile 到内存
      try {
        const sourceStat = await fs.stat(sourcePath);
        if (!sourceStat.isFile()) {
          sendBadRequest(res, '外部会话 sourcePath 必须是文件');
          return;
        }
        if (sourceStat.size > MAX_IMPORT_BYTES) {
          sendBadRequest(res, '外部会话文件超过 10MB 限制');
          return;
        }
        raw = await fs.readFile(sourcePath, 'utf8');
      } catch (err) {
        // @ignore-catch — 读取失败已在响应中明确返回
        sendBadRequest(
          res,
          `无法读取外部会话文件: ${err instanceof Error ? err.message : String(err)}`
        );
        return;
      }
    }
    if (Buffer.byteLength(raw, 'utf8') > MAX_IMPORT_BYTES) {
      sendBadRequest(res, '外部会话文件超过 10MB 限制');
      return;
    }
    const contentHash = externalImportSourceHash(raw);
    const sourceKey = sourcePath ?? `inline:${contentHash}`;
    const ledger = await readLedgerFile();
    if (isExternalSessionImported(ledger, sourceKey, contentHash)) {
      sendJsonPayload(
        req,
        res,
        {
          created: false,
          skipped: true,
          reason: 'already_imported',
          importedCount: 0,
        },
        200
      );
      return;
    }
    const parsed = parseExternalSessionJsonl(raw);
    if (!parsed.ok || parsed.messages.length === 0) {
      sendBadRequest(res, '无法解析出有效的 user/assistant 消息');
      return;
    }
    const coreAPI = getCoreAPI();
    await coreAPI.ensureSessionsLoaded();
    const title =
      typeof data.title === 'string' && data.title.trim()
        ? data.title.trim()
        : (parsed.title ?? 'Imported external session');
    const cwd =
      typeof data.cwd === 'string' && data.cwd.trim()
        ? data.cwd.trim()
        : parsed.cwd;
    const session = await coreAPI.createSession({
      title,
      metadata: {
        importedFrom: sourcePath ?? 'inline',
        importedContentHash: contentHash,
        ...(cwd ? { workspacePath: cwd } : {}),
      },
    });
    const chatManager = coreAPI.getChatManager() as unknown as {
      appendStreamEvent?: (
        sid: string,
        event: Record<string, unknown>
      ) => Promise<{ ok?: boolean; reason?: string } | undefined>;
      ensureDurabilityBarrier?: (
        sid: string,
        boundary: string
      ) => Promise<void>;
    };
    if (typeof chatManager.appendStreamEvent !== 'function') {
      await coreAPI.deleteSession(session.id).catch(() => {
        // @ignore-catch — 回滚失败仅记录日志
        logger.warn('外部导入回滚会话失败', { sessionId: session.id });
      });
      sendApiError(res, {
        status: 503,
        code: 'service_unavailable',
        message: '会话事件写入不可用',
      });
      return;
    }
    const templates = buildExternalImportEvents(parsed.messages);
    let appendedCount = 0;
    try {
      for (const template of templates) {
        const appended = await chatManager.appendStreamEvent(session.id, {
          type: template.type,
          schemaVersion: 1,
          seq: 0,
          time: template.time,
          sessionId: session.id,
          data: template.data,
        });
        if (
          !appended ||
          (typeof appended === 'object' && appended.ok === false)
        ) {
          throw new Error(`事件追加失败: ${template.type}`);
        }
        appendedCount += 1;
      }
      if (typeof chatManager.ensureDurabilityBarrier === 'function') {
        await chatManager.ensureDurabilityBarrier(
          session.id,
          'before_next_step'
        );
      }
    } catch (err) {
      logger.warn('外部会话导入写入事件失败，回滚子会话', {
        sessionId: session.id,
        appendedCount,
        error: err instanceof Error ? err.message : String(err),
      });
      await coreAPI.deleteSession(session.id).catch(() => {
        // @ignore-catch — 回滚失败仅记录日志
        logger.warn('外部导入回滚会话失败', { sessionId: session.id });
      });
      sendApiError(res, {
        status: 500,
        code: 'import_failed',
        message: '外部会话事件写入失败',
      });
      return;
    }
    const nextLedger = recordExternalSessionImport(ledger, {
      sourceKey,
      contentHash,
      sessionId: session.id,
      importedAt: Date.now(),
      messageCount: parsed.messages.length,
    });
    try {
      // #2863：唯一临时文件 + rename 原子替换，避免 ledger 半写/覆盖丢条目
      await writeFileAtomic(
        getExternalImportLedgerPath(),
        JSON.stringify(nextLedger, null, 2)
      );
    } catch (err) {
      // @ignore-catch — ledger 写失败不回滚已导入会话，但记录告警
      logger.warn('外部会话导入 ledger 写入失败', {
        sessionId: session.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    // 2026-12-28 Issue #1741（对标 create/fork/sidechat 广播）：导入成功创建会话后广播，
    // 让其他窗口/标签页会话列表实时同步。
    ctx.broadcastEvent('session:created', { id: session.id });
    sendJsonPayload(
      req,
      res,
      {
        created: true,
        skipped: false,
        sessionId: session.id,
        title,
        importedCount: parsed.messages.length,
        eventCount: appendedCount,
        skippedLines: parsed.skippedLines,
        ...(cwd ? { cwd } : {}),
      },
      201
    );
  } catch (err) {
    logger.warn('外部会话导入失败', {
      error: err instanceof Error ? err.message : String(err),
    });
    await handleError(err, {
      module: 'infra:http',
      action: 'session_external_import',
    });
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '外部会话导入失败' }));
    }
  }
}

/**
 * #2863：外部导入 ledger 读改写串行化，避免并发导入重复建会话/互相覆盖账本。
 */
export async function handleImportExternalSession(
  ctx: HandlerCtx,
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  const run = externalImportChain.then(() =>
    handleImportExternalSessionUnlocked(ctx, req, res)
  );
  externalImportChain = run.catch(() => {
    /* 前一导入失败不阻断后续排队导入 */
  });
  return run;
}
