// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// ChatStream 工具调用两阶段的 chunk 产物（P3-2，2026-11-16）
//
// 原为 `CoreAPIImpl.chatStream` 内 `onToolCall` 闭包的两段内联分支（start / end，约 280 行），
// 使 CoreAPIImpl.ts 逼近单文件 2000 行上限（R04-001）⇒ 整段外移为独立模块。
// 判定、文案、日志与副作用顺序**逐字保留**；`this.*` 改为经 ctx 显式传入。

import * as fs from 'fs';
import { isPathWithin, resolveOutputDir } from '@openliri/infra/environment';
import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
import { handleError } from '@openliri/infra/error';
import { getLogger } from '@openliri/infra/monitoring';
import {
  TOOL_CALL_COMPLETED_STATUS,
  TOOL_CALL_FAILED_STATUS,
  TOOL_CALL_INITIAL_STATUS,
} from '@openliri/service/execution';
import { STATUS_TYPE } from '@shared/types';
import type { ChatManager } from '@modules/chat';
import type { SessionTitling } from '@openliri/service/runtime/api/sessionTitling';
import type { ToolCallEventDetail } from '@modules/session/types/message';
import type { ChatStreamChunk } from './CoreAPI';

const logger = getLogger('runtime:core-api');

/** 文件变更摘要（供上层聚合为 unified diff 卡片） */
export type PendingFileDiff = {
  file: string;
  diff: string;
  additions: number;
  deletions: number;
};

/**
 * 阶段 3（2026-12-25）：每轮变更摘要的单文件上限（对齐 DSH workspace-changes）。
 * 超过上限的文件只登记元数据并标 `oversized`，不读取正文/不计算 diff（不阻塞交付）。
 */
export const MAX_WORKSPACE_CHANGE_FILE_BYTES = 2 * 1024 * 1024;

/** office:edit 及其历史别名（模块工具名，不在内置常量表内） */
const STREAM_OFFICE_EDIT_TOOL_NAMES = new Set([
  'office:edit',
  'office_edit',
  'doc_edit',
]);

function statFileSize(filePath: string): number | undefined {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() ? st.size : undefined;
  } catch {
    // @ignore-catch — 文件不存在/无法 stat ⇒ 不登记字节元数据
    return undefined;
  }
}

/**
 * 阶段 3 边界补齐（2026-12-25）：交付物文件必须位于“允许目录”内的普通文件。
 * 允许根 = 全局输出目录 + 当前会话工作区（metadata.workspacePath，若存在）。
 */
function resolveAllowedDeliverableRoots(ctx: ToolCallStreamContext): string[] {
  const roots = new Set<string>();
  try {
    roots.add(resolveOutputDir());
  } catch {
    // @ignore-catch — 输出目录解析失败时不加入该根，继续尝试会话工作区
  }
  try {
    const sessions = ctx.chatManager?.getSessions?.() ?? [];
    const session = sessions.find((item) => item.id === ctx.sessionId) as
      | { metadata?: Record<string, unknown> }
      | undefined;
    const workspacePath = session?.metadata?.['workspacePath'];
    if (typeof workspacePath === 'string' && workspacePath) {
      roots.add(workspacePath);
    }
  } catch {
    // @ignore-catch — 会话列表读取失败仍由输出目录兜底
  }
  return [...roots];
}

function isAllowedDeliverableFile(
  filePath: string,
  ctx: ToolCallStreamContext
): boolean {
  if (statFileSize(filePath) === undefined) return false;
  const roots = resolveAllowedDeliverableRoots(ctx);
  return roots.some((root) => isPathWithin(root, filePath));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      // @ignore-catch — 非 JSON 结果 ⇒ 不按结构化对象解析
      return null;
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

/**
 * 阶段 3：登记 office 工具（doc_generate / office:edit）交付物到本轮 tracker。
 * 失败工具不登记；文件不存在不登记幽灵条目；超大文件标 oversized 不阻塞。
 */
function registerOfficeArtifacts(
  toolName: string,
  data: Record<string, unknown> | null,
  ctx: ToolCallStreamContext
): void {
  if (!data) return;
  const isDocGenerate = toolName === TOOL_NAME_CONSTANTS.doc_generate;
  const isOfficeEdit = STREAM_OFFICE_EDIT_TOOL_NAMES.has(toolName);
  if (!isDocGenerate && !isOfficeEdit) return;

  const tracker = ctx.sessionTitling.getExecutionPhaseTracker(ctx.sessionId);
  if (!tracker.getCurrentPhase()) {
    tracker.enter('implementing', '工具执行');
  }

  if (isDocGenerate) {
    const filePath = typeof data.filePath === 'string' ? data.filePath : '';
    if (!filePath) return;
    if (!isAllowedDeliverableFile(filePath, ctx)) return;
    const primarySize = statFileSize(filePath);
    if (primarySize === undefined) return;
    const pdfPath = typeof data.pdfPath === 'string' ? data.pdfPath : '';
    const files = [filePath];
    if (pdfPath && isAllowedDeliverableFile(pdfPath, ctx)) files.push(pdfPath);
    const oversized = primarySize > MAX_WORKSPACE_CHANGE_FILE_BYTES;
    const displayName =
      typeof data.fileName === 'string' && data.fileName
        ? data.fileName
        : filePath;
    tracker.addArtifact({
      type: 'report',
      summary: `生成 ${displayName}${files.length > 1 ? ' 与 PDF' : ''}`,
      files,
      change: 'added',
      afterBytes: primarySize,
      ...(oversized
        ? {
            oversized: true,
            note: '文件超过变更摘要上限，仅登记元数据（未读取正文）',
          }
        : {}),
    });
    return;
  }

  const filePath =
    typeof data.file === 'string' && data.file
      ? data.file
      : typeof data.filePath === 'string' && data.filePath
        ? data.filePath
        : '';
  if (!filePath) return;
  if (!isAllowedDeliverableFile(filePath, ctx)) return;
  const destSize = statFileSize(filePath);
  if (destSize === undefined) return;
  const summaryObj = asRecord(data.changeSummary);
  const beforeBytes =
    summaryObj && typeof summaryObj.beforeBytes === 'number'
      ? summaryObj.beforeBytes
      : undefined;
  const afterBytes =
    summaryObj && typeof summaryObj.afterBytes === 'number'
      ? summaryObj.afterBytes
      : destSize;
  const oversized = afterBytes > MAX_WORKSPACE_CHANGE_FILE_BYTES;
  const changeSummaryText =
    summaryObj && typeof summaryObj.summary === 'string'
      ? summaryObj.summary
      : '';
  const overwritten =
    data.overwritten === true || data.saveMode === 'overwrite';
  const fileName = filePath.split(/[\\/]/).pop() || filePath;
  tracker.addArtifact({
    type: 'report',
    summary: `编辑 ${fileName}${changeSummaryText ? `：${changeSummaryText}` : ''}`,
    files: [filePath],
    change: overwritten ? 'modified' : 'added',
    ...(typeof beforeBytes === 'number' ? { beforeBytes } : {}),
    afterBytes,
    ...(oversized
      ? {
          oversized: true,
          note: '文件超过变更摘要上限，仅登记元数据（未读取正文）',
        }
      : changeSummaryText
        ? { note: changeSummaryText }
        : {}),
  });
}

/** 两阶段共享的上下文：闭包外部状态 + 两处宿主能力 */
export type ToolCallStreamContext = {
  sessionId: string;
  pendingEvents: ChatStreamChunk[];
  pendingFileDiffs: PendingFileDiff[];
  /** tool:completed 事件携带的结果数据（按 toolCallId 暂存，完成时注入并出栈） */
  toolResultCache: Map<string, unknown>;
  /** 文件写入工具 start 时缓存的旧内容（end 计算 diff 后清理） */
  fileOldContentCache: Map<string, string>;
  /** 阶段 3：文件写入工具 start 时缓存的旧字节数（用于净变化/oversized 判定） */
  fileOldSizeCache?: Map<string, number>;
  /** 阶段 3 边界补齐：本轮首次触碰文件的旧内容（同轮多次编辑聚合成一条净 diff） */
  roundFileBaseCache?: Map<string, string>;
  sessionTitling: SessionTitling;
  chatManager: ChatManager;
  /** 由 chatStream 传入（D-227：app 层符号只在该方法内动态导入，禁止上提到模块顶层） */
  computeUnifiedDiff: (
    oldContent: string,
    newContent: string,
    filePath?: string
  ) => { diff: string; additions: number; deletions: number };
};

/**
 * 工具调用 start 阶段：缓存文件旧内容（供 end 计算 unified diff）+ 推送状态/工具卡片。
 */
export function emitToolCallStart(
  toolName: string,
  toolCallId: string,
  detail: ToolCallEventDetail | undefined,
  ctx: Pick<
    ToolCallStreamContext,
    | 'sessionId'
    | 'pendingEvents'
    | 'fileOldContentCache'
    | 'fileOldSizeCache'
    | 'roundFileBaseCache'
  >
): void {
  // detail 为结构化对象，直接取完整参数（不再截断字符串 JSON.parse）
  const toolArgs = detail?.args ?? {};
  const argsKeyCount = Object.keys(toolArgs).length;
  logger.debug('chatStream:onToolCall start', {
    sessionId: ctx.sessionId,
    toolName,
    toolCallId,
    argsKeyCount,
    argsEmpty: argsKeyCount === 0,
  });

  // E-1 diff（2026-08-23）：文件写入工具 start 时缓存旧内容（供 end 计算 unified diff）
  const fileWritingToolStart = [
    'file_write',
    'file_edit',
    'FileWrite',
    'FileEdit',
    'write',
    'create_file',
    'edit_file',
  ].includes(toolName);
  if (fileWritingToolStart) {
    const filePathArg =
      (toolArgs as { file_path?: unknown }).file_path ??
      (toolArgs as { filePath?: unknown }).filePath ??
      (toolArgs as { path?: unknown }).path;
    if (typeof filePathArg === 'string' && filePathArg) {
      try {
        if (fs.existsSync(filePathArg)) {
          const oldSize = fs.statSync(filePathArg).size;
          ctx.fileOldSizeCache?.set(filePathArg, oldSize);
          // 阶段 3：超大文件不读取正文（避免内存峰值），标 oversized 不阻塞
          if (oldSize <= MAX_WORKSPACE_CHANGE_FILE_BYTES) {
            const oldContent = fs.readFileSync(filePathArg, 'utf-8');
            ctx.fileOldContentCache.set(filePathArg, oldContent);
            // 同轮多次编辑：保留首次触碰时的旧内容作为净 diff 基线
            if (
              ctx.roundFileBaseCache &&
              !ctx.roundFileBaseCache.has(filePathArg)
            ) {
              ctx.roundFileBaseCache.set(filePathArg, oldContent);
            }
          }
        }
      } catch {
        // @ignore-catch — 旧内容读取失败时跳过 diff 基线
        // 旧内容读取失败则不计算 diff（不影响工具执行）
      }
    }
  }

  ctx.pendingEvents.push({
    type: 'status',
    content: `🔧 Running tool: ${toolName}`,
    sessionId: ctx.sessionId,
    toolCallId,
    // L3（2026-08-23）：结构化 statusType（CS02）——前端 GroupStatusLine
    // 据此判断运行中，不再字符串匹配 "Running"
    statusType: STATUS_TYPE.TOOL_RUNNING,
  } as ChatStreamChunk);

  // 图像工具：流式返回进度状态（A-4：改用名称常量表；原 `image_analyze` 非注册名已订正）
  const imageStatus =
    toolName === TOOL_NAME_CONSTANTS.image_generate
      ? '🎨 AI is generating an image...'
      : toolName === TOOL_NAME_CONSTANTS.image_analysis ||
          toolName === TOOL_NAME_CONSTANTS.image
        ? '🔍 AI is analyzing the image...'
        : null;
  if (imageStatus) {
    ctx.pendingEvents.push({
      type: 'status',
      content: imageStatus,
      sessionId: ctx.sessionId,
      statusType: STATUS_TYPE.TOOL_RUNNING,
    } as ChatStreamChunk);
  }

  ctx.pendingEvents.push({
    type: 'tool_call',
    content: '',
    sessionId: ctx.sessionId,
    toolCall: {
      id: toolCallId,
      name: toolName,
      arguments: toolArgs,
      status: TOOL_CALL_INITIAL_STATUS,
    },
  } as ChatStreamChunk);
}

/**
 * 工具调用 end 阶段：失败/完成状态、写入路径提取（交付物登记 + unified diff 推送）、
 * tool:completed 结果注入与 create_project 导航元数据/会话关联。
 */
export function emitToolCallEnd(
  toolName: string,
  toolCallId: string,
  detail: ToolCallEventDetail | undefined,
  ctx: ToolCallStreamContext
): void {
  const { sessionId: finalSessionId, pendingEvents } = ctx;
  const isFailed = detail?.ok === false;
  const failMsg = detail?.message?.replace(/^失败:\s*/, '');
  logger.debug('chatStream:onToolCall end', {
    sessionId: finalSessionId,
    toolName,
    toolCallId,
    isFailed,
    failMsg,
    resultType: typeof detail?.result,
    resultLength:
      typeof detail?.result === 'string' ? detail.result.length : undefined,
  });
  pendingEvents.push({
    type: 'status',
    content: isFailed
      ? `❌ Tool ${toolName} failed${failMsg ? ` — ${failMsg}` : ''}`
      : `✅ Tool ${toolName} completed`,
    sessionId: finalSessionId,
    toolCallId,
    // L3（2026-08-23）：结构化 statusType（CS02）——前端据此判断完成/失败
    statusType: isFailed ? STATUS_TYPE.TOOL_FAILED : STATUS_TYPE.TOOL_COMPLETED,
  } as ChatStreamChunk);

  // 从工具执行结果中提取文件路径（file_write 等工具的 result 包含完整路径）
  // detail.result 为原始结果（字符串或对象），路径可能为 JSON 转义双斜杠
  let extractedArgs: Record<string, unknown> = {};
  const isFileWritingTool = [
    'file_write',
    'file_edit',
    'file_create',
    'write',
    'create_file',
    'edit_file',
  ].includes(toolName);
  if (isFileWritingTool && detail?.result != null && !isFailed) {
    let resultText = '';
    if (typeof detail.result === 'string') {
      resultText = detail.result;
    } else {
      try {
        resultText = JSON.stringify(detail.result) ?? '';
      } catch {
        // @ignore-catch — 不可序列化结果跳过路径提取
        // 循环引用等不可序列化结果，跳过路径提取
      }
    }
    const normalized = resultText.replace(/\\\\/g, '\\');
    const winPathMatch = normalized.match(
      /([A-Za-z]:\\(?:[^"\\]+\\)*[^"\\]+\.[a-zA-Z0-9]{1,10})/
    );
    if (winPathMatch) {
      extractedArgs = { file_path: winPathMatch[1] };
    }
    // E-1 接入（2026-08-23）：文件写入工具完成 → 记录交付物到 ExecutionPhaseTracker
    // 阶段 3（2026-12-25）：补净变化元数据（change/beforeBytes/afterBytes/oversized）
    // 阶段 3 边界补齐：仅登记允许目录内的普通文件（防止越界/幽灵交付物）
    if (winPathMatch && isAllowedDeliverableFile(winPathMatch[1], ctx)) {
      const tracker =
        ctx.sessionTitling.getExecutionPhaseTracker(finalSessionId);
      if (!tracker.getCurrentPhase()) {
        tracker.enter('implementing', '工具执行');
      }
      const beforeBytes = ctx.fileOldSizeCache?.get(winPathMatch[1]);
      const afterBytes = statFileSize(winPathMatch[1]);
      const hadOldContent =
        ctx.fileOldContentCache.has(winPathMatch[1]) ||
        beforeBytes !== undefined;
      const oversized =
        (afterBytes ?? 0) > MAX_WORKSPACE_CHANGE_FILE_BYTES ||
        (beforeBytes ?? 0) > MAX_WORKSPACE_CHANGE_FILE_BYTES;
      tracker.addArtifact({
        type: 'code',
        summary: `${toolName} 写入文件`,
        files: [winPathMatch[1]],
        change: hadOldContent ? 'modified' : 'added',
        ...(typeof beforeBytes === 'number' ? { beforeBytes } : {}),
        ...(typeof afterBytes === 'number' ? { afterBytes } : {}),
        ...(oversized
          ? {
              oversized: true,
              note: '文件超过变更摘要上限，仅登记元数据（未读取正文）',
            }
          : {}),
      });
    }
    // E-1 diff（2026-08-23）：文件变更前后 → unified diff（start 时已缓存旧内容）
    // 阶段 3：超大文件不读正文/不算 diff（已标 oversized，不阻塞）
    // 阶段 3 边界补齐：同一文件本轮多次编辑 → 以首轮旧内容为基线重算并替换，
    // 只保留一条净 diff（改回原样则移除该条）。
    if (
      winPathMatch &&
      (ctx.fileOldContentCache.has(winPathMatch[1]) ||
        ctx.roundFileBaseCache?.has(winPathMatch[1])) &&
      (statFileSize(winPathMatch[1]) ?? 0) <= MAX_WORKSPACE_CHANGE_FILE_BYTES
    ) {
      try {
        const filePath = winPathMatch[1];
        const baseline =
          ctx.roundFileBaseCache?.get(filePath) ??
          ctx.fileOldContentCache.get(filePath)!;
        const newContent = fs.readFileSync(filePath, 'utf-8');
        const { diff, additions, deletions } = ctx.computeUnifiedDiff(
          baseline,
          newContent,
          filePath
        );
        const existingIndex = ctx.pendingFileDiffs.findIndex(
          (item) => item.file === filePath
        );
        if (diff) {
          const entry = { file: filePath, diff, additions, deletions };
          if (existingIndex >= 0) ctx.pendingFileDiffs[existingIndex] = entry;
          else ctx.pendingFileDiffs.push(entry);
        } else if (existingIndex >= 0) {
          ctx.pendingFileDiffs.splice(existingIndex, 1);
        }
      } catch {
        // @ignore-catch — diff 计算失败不影响工具执行
        // diff 计算失败不影响工具执行
      } finally {
        ctx.fileOldContentCache.delete(winPathMatch[1]);
        ctx.fileOldSizeCache?.delete(winPathMatch[1]);
      }
    } else if (winPathMatch) {
      ctx.fileOldContentCache.delete(winPathMatch[1]);
      ctx.fileOldSizeCache?.delete(winPathMatch[1]);
    }
    // 排查日志：打印 end 回调接收的完整 result 对象，确认文件路径提取正确
    logger.debug('chatStream:onToolCall end 路径提取', {
      sessionId: finalSessionId,
      toolName,
      toolCallId,
      isFailed,
      resultType: typeof detail.result,
      resultTextLength: resultText.length,
      resultText, // 完整 result（JSON 序列化文本），供核对路径来源
      normalizedLength: normalized.length,
      pathMatched: !!winPathMatch,
      extractedArgs,
    });
  }

  // 从缓存中查询 tool:completed 事件携带的结果数据并注入到完成块
  const cachedResult = ctx.toolResultCache.get(toolCallId);
  if (cachedResult) {
    ctx.toolResultCache.delete(toolCallId);
    logger.debug('chatStream:onToolCall end tool:completed 缓存命中', {
      sessionId: finalSessionId,
      toolName,
      toolCallId,
      cachedKeys: Object.keys(cachedResult).slice(0, 10),
    });
  }

  // 阶段 3：office 工具（生成/编辑）完成 → 登记交付物（doc_generate / office:edit）
  if (!isFailed) {
    const officeResultData = asRecord(detail?.result) ?? asRecord(cachedResult);
    if (officeResultData) {
      try {
        registerOfficeArtifacts(toolName, officeResultData, ctx);
      } catch (artifactErr) {
        // @ignore-catch — 交付物登记失败不影响工具结果
        logger.debug('chatStream:office 交付物登记失败', {
          sessionId: finalSessionId,
          toolName,
          error: String(artifactErr),
        });
      }
    }
  }

  pendingEvents.push({
    type: 'tool_call',
    content: '',
    sessionId: finalSessionId,
    toolCall: {
      id: toolCallId,
      name: toolName,
      arguments: extractedArgs,
      status: isFailed ? TOOL_CALL_FAILED_STATUS : TOOL_CALL_COMPLETED_STATUS,
      // 将 tool:completed 事件的结果数据注入到完成块，确保前端能正确渲染
      result: cachedResult ? { success: true, data: cachedResult } : undefined,
    },
    // create_project 工具完成后注入导航建议元数据 + 关联 session
    _meta:
      toolName === TOOL_NAME_CONSTANTS.create_project && cachedResult
        ? (() => {
            // cachedResult 是 toolResult.data — 对于 create_project 是 JSON 字符串
            const rawData =
              typeof cachedResult === 'string'
                ? JSON.parse(cachedResult as unknown as string)
                : (cachedResult as Record<string, unknown>);
            return {
              action: 'suggest_navigate',
              target: `/projects?open=${rawData?.projectId}`,
              label: '查看项目',
            };
          })()
        : undefined,
  } as ChatStreamChunk);

  // create_project 工具完成后关联 session 到新项目
  if (
    toolName === TOOL_NAME_CONSTANTS.create_project &&
    cachedResult &&
    finalSessionId
  ) {
    try {
      const rawData =
        typeof cachedResult === 'string'
          ? JSON.parse(cachedResult as unknown as string)
          : (cachedResult as Record<string, unknown>);
      const projectId = rawData?.projectId as string | undefined;
      if (projectId) {
        const s = ctx.chatManager
          .getSessions()
          .find((s) => s.id === finalSessionId);
        if (s && !s.metadata?.projectId) {
          if (!s.metadata) {
            (s as unknown as Record<string, unknown>).metadata = {};
          }
          s.metadata.projectId = projectId;
          // P0-D: 持久化 projectId，防止重启后丢失
          void ctx.chatManager.persistSessionMetadata(s).catch((e: unknown) =>
            handleError(e, {
              module: 'runtime:core-api',
              action: 'persistSessionMetadata_afterCreateProject',
            })
          );
        }
      }
    } catch {
      // @ignore-catch — 项目关联持久化失败不影响主流程
      /* 关联失败不影响主流程 */
    }
  }
}
