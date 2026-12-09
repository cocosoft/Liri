/**
 * write_project_file 工具
 *
 * 向项目 sandbox 写入文件。AI 产出文件（报告、代码、分析等）时自动调用。
 * 路径安全校验：仅允许写入 sandboxPath 内的文件，防止路径穿越。
 *
 * MIT License - Copyright (c) 2026 Liri
 */

import type { Tool } from '@openliri/infra/utils/toolContract/Tool';
import {
  createToolResult,
  ErrorLevel,
  ToolExecutionStatus,
} from '@openliri/infra/utils/toolContract/ToolResult';
import type { ToolResult } from '@openliri/infra/utils/toolContract/ToolResult';
import {
  failProjectTool,
  projectIdMissingMessage,
} from '@modules/tools/projectToolGuidance';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { getLogger, getOTelTracing } from '@openliri/infra/monitoring';
import { SpanStatusCode } from '@opentelemetry/api';
import { handleError } from '@openliri/infra/error';
import { resolveDataDir } from '@openliri/infra/environment';
import { getSessionOwner } from '@openliri/service/execution';
import {
  resolveIsolatedFileTarget,
  type IsolatedFileTarget,
} from '@modules/tools/utils/isolatedFileIo';
import { createProjectStore } from '@modules/workspace/ProjectStore';
import { WorkItemStore } from '@modules/workspace/WorkItemStore';
import {
  writeFileSync,
  existsSync,
  mkdirSync,
  realpathSync,
  readFileSync,
  statSync,
} from 'fs';
import { resolve, normalize, dirname, basename, extname, join } from 'path';

const logger = getLogger('tools:write_project_file');

// P0-1 方案一 1b：交付类扩展名 —— 落盘后自动登记为项目「成果」
const DELIVERABLE_EXTENSIONS = new Set([
  '.docx',
  '.pptx',
  '.pdf',
  '.html',
  '.xlsx',
  '.md',
  '.png',
  '.jpg',
  '.jpeg',
  '.svg',
]);

/**
 * 判断是否应为交付物（自动登记成果）。
 * 排除：临时/隐藏文件（路径任一段以 `_` 开头，如 _chk*.py、_pptx_preview/、_temp_*）。
 */
function isDeliverablePath(relativePath: string): boolean {
  const segments = relativePath.split(/[\\/]/);
  if (segments.some((seg) => seg.startsWith('_'))) return false;
  return DELIVERABLE_EXTENSIONS.has(extname(relativePath).toLowerCase());
}

// P4-1: Store 单例化（**按数据目录缓存**：`LIRI_DATA_DIR` 变化时重建，
// 避免"首个子系统用旧目录建好单例后，后续指向新目录的读取看不到项目"。
// 生产环境 dir 恒定 ⇒ 行为等价；测试用临时目录隔离时才有区别。）
let _storesDir: string | null = null;
let _workItemStore: WorkItemStore | null = null;
let _projectStore: ReturnType<typeof createProjectStore> | null = null;
function getStores() {
  const dataDir = resolveDataDir();
  if (!_workItemStore || !_projectStore || _storesDir !== dataDir) {
    _workItemStore = new WorkItemStore(dataDir);
    _projectStore = createProjectStore(dataDir, _workItemStore);
    _storesDir = dataDir;
  }
  return { projectStore: _projectStore };
}

/**
 * 一期 O1-3（2026-09-24「会话暴露问题分析与优化方案」§五）：**失败必须可判定**。
 *
 * 此前本工具的**全部 6 条失败路径**都返回 `createToolResult(null, { newMessages })` ——
 * 载荷 `null`，与"成功但空载荷"**不可区分**，失败原因只写在 `newMessages` 文案里。
 * 会话实测（`chat-export-1790220958578.md` §S7）中模型据此得到"返回空对象"，
 * **无法判定是否落盘成功**，最终绕道 `file_write` 写到应用输出目录（问题清单 W1）；
 * 同时也违反项目既有约定「工具失败信息必须落 `error` 字段供前端展示」。
 */
function failResult(message: string, errorLevel: ErrorLevel): ToolResult<null> {
  return failProjectTool(message, errorLevel);
}

/**
 * P3-2（复杂度清理）：**沙箱边界围栏**（从 `execute` 逐字外移）。
 *
 * 两条路都必须过词法围栏（`resolve` 已消解 `..`，宿主与隔离环境口径一致）：
 * - 隔离分支：目标不在宿主，`exists/realpath` 不适用 ⇒ 只做词法围栏；
 * - 宿主分支：sandbox 不存在则自动创建，已存在文件做 realpath 包含判定，
 *   新文件**先**做归一化路径围栏（必须在 mkdir 之前，避免越界路径先在 sandbox 外建目录），
 *   再逐级 realpath 校验 sandbox 之下的各级目录（T-⑥14 / T-④02 根因修复口径）。
 *
 * @returns 越界拒绝结果；`null` ⇒ 允许继续写入。
 */
function enforceSandboxBoundary(params: {
  projectId: string;
  targetRelative: string;
  sandboxPath: string;
  rawPath: string;
  isolated: IsolatedFileTarget | null;
  /** 越界拒绝前的 span 标记（原实现在此处置 OK，不改语义） */
  markSpanOk: () => void;
}): ToolResult<null> | null {
  const {
    projectId,
    targetRelative,
    sandboxPath,
    rawPath,
    isolated,
    markSpanOk,
  } = params;
  // **词法**围栏（`resolve` 已消解 `..`）：两条路都必须过（宿主与隔离环境一致）
  const sandboxAbs = resolve(sandboxPath);
  const isLexicallyInside = (p: string): boolean =>
    p === sandboxAbs ||
    p.startsWith(sandboxAbs + '\\') ||
    p.startsWith(sandboxAbs + '/');

  // 越界拒绝：**落 `error`**（原仅写 newMessages ⇒ 载荷 null 且无 error = 失败不可判定）
  const rejectOutOfSandbox = (): ToolResult<null> => {
    markSpanOk();
    logger.warn('安全拒绝：写入路径超出项目文件夹范围', {
      projectId,
      path: targetRelative,
    });
    return failResult(
      '安全拒绝：文件路径超出项目文件夹范围',
      ErrorLevel.RECOVERABLE
    );
  };

  if (isolated) {
    // 隔离分支：只做**词法**围栏（目标不在宿主，exists/realpath 校验不适用；
    // 落点由适配器在容器/远端创建，目录由 `io.mkdir` 递归建）。
    if (!isLexicallyInside(rawPath)) {
      return rejectOutOfSandbox();
    }
    return null;
  }

  // 确保 sandbox 存在（P0-3: 不存在则自动创建，与上传接口行为对齐；
  // 自动建项目 delaySandbox 场景首次写入时在此落点创建）
  if (!existsSync(sandboxPath)) {
    mkdirSync(sandboxPath, { recursive: true });
    logger.info('自动创建项目文件夹', {
      projectId,
      sandboxPath,
    });
  }

  // realpath 校验（sandbox 必须存在才能调用 realpath）
  const realSandbox = realpathSync(sandboxPath);
  // 路径包含判定（保留既有 `\\` / `/` 双写口径）；**sandbox 根自身视为在内**
  const isInsideSandbox = (p: string): boolean =>
    p === realSandbox ||
    p.startsWith(realSandbox + '\\') ||
    p.startsWith(realSandbox + '/');

  // 如果目标文件已存在，检查是否在 sandbox 内
  if (existsSync(rawPath)) {
    if (!isInsideSandbox(realpathSync(rawPath))) {
      return rejectOutOfSandbox();
    }
    return null;
  }

  // 新文件：**先做归一化路径围栏**——必须在 mkdir 之前，
  // 避免越界路径被 `mkdirSync(recursive)` 先在 sandbox 外创建目录
  if (!isLexicallyInside(rawPath)) {
    return rejectOutOfSandbox();
  }
  const parentDir = dirname(rawPath);
  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true });
  }
  // T-⑥14 / T-④02 根因修复（2026-10-03）：逐级 realpath **只校验 sandbox 之下**的各级目录。
  // 原实现把 sandbox 根自身也纳入判定，而 `realSandbox.startsWith(realSandbox + sep)`
  // **恒为 false** ⇒ 循环走到根时必然拒绝 ⇒ **新文件写入一律被拒**（实测该会话 40+ 次
  // `write_project_file` 全部落此分支，返回"无 error 的空载荷"= 与 T-④02 描述的
  // "静默失败：不抛错、返回空对象、文件不落地"逐字吻合）。
  let checkDir = parentDir;
  while (checkDir.length > realSandbox.length) {
    if (existsSync(checkDir)) {
      if (!isInsideSandbox(realpathSync(checkDir))) {
        return rejectOutOfSandbox();
      }
    }
    const next = dirname(checkDir);
    if (next === checkDir) break;
    checkDir = next;
  }
  return null;
}

export class WriteProjectFileTool {
  static create(): Tool {
    return {
      name: 'write_project_file',
      description:
        '向项目文件夹写入文件。传入项目 ID、相对路径和文件内容。AI 产出物自动保存到项目文件夹。仅允许写入项目 sandbox 内的文件。' +
        '当内容已存在于本地文件（如 AI 刚生成的 md/html/docx/方案文档），必须优先传 source_file 路径而非复述长内容——' +
        '0 输出 token，无截断与内存爆炸风险。',
      // 条件必填（2026-11-23）：content 与 source_file 至少给一个（否则写出空文件）
      requiredAnyOf: [['content'], ['source_file']],
      /**
       * U-03（2026-11-23）：模型可见出参结构。
       * `data` 是 `JSON.stringify({path, sandboxPath, size, verified, readBackBytes})`
       * （写后回读校验的证据）⇒ 标量 string；失败分支传 `null`（无载荷不校验）。
       */
      outputJsonSchema: {
        type: 'string',
        description:
          'JSON 文本：{path, sandboxPath, size, verified, readBackBytes}（写后回读校验证据；失败分支无 data）',
      },
      params: [
        {
          name: 'projectId',
          type: 'string',
          description: '项目 ID',
          required: true,
        },
        {
          name: 'relativePath',
          type: 'string',
          description: '相对于项目文件夹的文件路径（如 分析报告.md）',
          required: true,
        },
        {
          name: 'content',
          type: 'string',
          description: '要写入的文件内容（小内容推荐；大内容推荐 source_file）',
          required: false,
        },
        {
          name: 'source_file',
          type: 'string',
          description:
            '本地已有文件路径，内容从该文件拷贝到项目文件夹。' +
            '大内容/长文档必须优先此项 — 0 输出 token、不截断。',
          required: false,
        },
      ],
      aliases: ['write_project', 'save_to_project'],
      isEnabled: () => true,
      isReadOnly: () => false,
      isDestructive: () => false,
      isConcurrencySafe: () => true,
      /**
       * §12.15（2026-10-23）：文件 IO 能力声明。
       *
       * 落点是**项目 sandbox**（不在会话工作区根下）⇒ 仅凭 `sandboxLevel` 无法证明隔离；
       * 免审批还要求 ① 项目 sandbox 已被挂载（`fileIoRoots` 覆盖 `resolveFileIoRoot`）
       * 与 ② 写入真的经适配器（`resolveIsolatedFileTarget` 命中）。两者缺一，S4b/S1b 拒绝。
       */
      sandboxLevel: 'file-io' as const,
      /**
       * PR-0 声明（2026-10-23 补齐）：本工具是**对象字面量**实现（非 `BaseTool`），
       * 没有 `getRiskClass()` ⇒ 若只依赖 `TOOL_EFFECTS` 派生，`resolveRiskClass()`
       * 会判成 `undeclared`（实测：沙箱豁免因此永远进不去）。显式声明 `write`。
       */
      riskClass: 'write' as const,
      /** 实际落点根 = 项目 sandbox（同步；供沙箱豁免 S4b 校验"已挂载"） */
      resolveFileIoRoot: (input: Record<string, unknown>) => {
        const projectId = String(input.projectId || '');
        if (!projectId) return undefined;
        try {
          return (
            getStores().projectStore.get(projectId)?.sandboxPath ?? undefined
          );
        } catch {
          return undefined;
        }
      },

      execute: async (
        input: Record<string, unknown>,
        context: ToolUseContext
      ) => {
        const otel = getOTelTracing();
        const span = otel.startSpanSafe('WriteProjectFileTool.execute');
        try {
          const projectId = String(input.projectId || '');
          const relativePath = String(input.relativePath || '');
          const rawContent = input.content;
          const hasContent =
            typeof rawContent === 'string' && rawContent.trim().length > 0;
          const sourceFile =
            typeof input.source_file === 'string' &&
            input.source_file.trim().length > 0
              ? input.source_file
              : undefined;

          span?.setAttribute('projectId', projectId);

          if (!projectId || !relativePath) {
            span?.setStatus({ code: SpanStatusCode.OK });
            // W2/Y（2026-09-25）：缺参时给出**可执行出路**。实机观测到模型在"找不到本项目"时
            // 反复探索工作区（180s 内 112 次工具调用）而非向用户索取 ⇒ 在此显式禁止该路径，
            // 并说明"生成类工具顶替"的后果（产物落全局输出目录、不登记「成果」）。
            return failResult(
              projectIdMissingMessage(),
              ErrorLevel.RECOVERABLE
            );
          }
          if (!hasContent && !sourceFile) {
            span?.setStatus({ code: SpanStatusCode.OK });
            return failResult(
              '缺少参数 content 或 source_file（内容在本地文件时必须优先使用 source_file，避免复述长内容导致 token 爆炸）',
              ErrorLevel.RECOVERABLE
            );
          }

          const { projectStore } = getStores();

          const project = projectStore.get(projectId);
          if (!project) {
            span?.setStatus({ code: SpanStatusCode.OK });
            return failResult(
              `项目 ${projectId} 不存在`,
              ErrorLevel.RECOVERABLE
            );
          }

          const sandboxPath = project.sandboxPath;
          if (!sandboxPath) {
            span?.setStatus({ code: SpanStatusCode.OK });
            return failResult('项目未配置文件夹路径', ErrorLevel.RECOVERABLE);
          }

          // 方案二 2b：单段交付类文件（无目录前缀）自动落入 output/ 目录，
          // 与提示词目录约定一致，避免交付物散落在项目根目录
          let targetRelative = relativePath;
          if (isDeliverablePath(relativePath) && !/[\\/]/.test(relativePath)) {
            targetRelative = join('output', relativePath);
          }

          // 路径安全校验
          const rawPath = resolve(sandboxPath, normalize(targetRelative));
          // §12.15（2026-10-23）：项目 sandbox 已被挂载进隔离环境 ⇒ 写入经适配器
          // （宿主 `node:fs` 不参与）；未挂载 / 本地工作区 ⇒ `null`，保持既有宿主路径。
          const isolated = resolveIsolatedFileTarget(rawPath);
          // P3-2（复杂度清理）：越界围栏（隔离 / 宿主两条路）整体外移为
          // `enforceSandboxBoundary(...)`（**逐字搬迁**，判定顺序与拒绝文案不变）。
          const boundaryReject = enforceSandboxBoundary({
            projectId,
            targetRelative,
            sandboxPath,
            rawPath,
            isolated,
            markSpanOk: () => span?.setStatus({ code: SpanStatusCode.OK }),
          });
          if (boundaryReject) return boundaryReject;

          // source_file 优先：从盘读（0 输出 token）；隔离环境下源文件也可能在环境内
          let effectiveContent: string;
          if (sourceFile && !hasContent) {
            const src = resolve(sourceFile);
            const srcIsolated = resolveIsolatedFileTarget(src);
            if (!srcIsolated && !existsSync(src)) {
              span?.setStatus({ code: SpanStatusCode.OK });
              return createToolResult(null, {
                newMessages: [
                  {
                    role: 'assistant' as const,
                    content: `source_file 指定的文件不存在: ${src}`,
                  },
                ],
              });
            }
            try {
              effectiveContent = srcIsolated
                ? await srcIsolated.io.readFile(srcIsolated.isolatedPath)
                : readFileSync(src, 'utf-8');
              logger.info(
                'WriteProjectFileTool: source_file 读取成功，写入项目',
                {
                  projectId,
                  sourceFile: src,
                  target: targetRelative,
                  bytes: Buffer.byteLength(effectiveContent),
                  isolated: Boolean(srcIsolated),
                }
              );
            } catch (e) {
              span?.setStatus({ code: SpanStatusCode.OK });
              return failResult(
                `source_file 读取失败: ${src}（${e instanceof Error ? e.message : String(e)}）`,
                ErrorLevel.RECOVERABLE
              );
            }
          } else {
            effectiveContent = String(rawContent || '');
          }

          if (isolated) {
            // 隔离环境内落盘：目录递归创建 + 写 + 回读，全经适配器（宿主 fs 不参与）
            await isolated.io.mkdir(dirname(isolated.isolatedPath));
            await isolated.io.writeFile(
              isolated.isolatedPath,
              effectiveContent
            );
          } else {
            writeFileSync(rawPath, effectiveContent, 'utf-8');
          }

          // T-⑥14 / T-④02（2026-10-03）：**写后回读校验（read-after-write）**。
          //
          // 背景（导出 `1790949654470` 实测）：会话中 `write_project_file` 返回结果不可判定
          // （tool 消息 payload 缺失），模型与用户都无法确认是否落盘；叠加"宣称已写 → 自查
          // 不存在"的矛盾（同会话 `output/01..17` 的 17 份建议文件**确实未落盘**）。
          // 原实现写完 `writeFileSync` 即报成功，**不校验实际落地** ⇒ 静默失败可伪装成功。
          // 现以「写前字节数 vs 写后 `statSync().size`」复核；不一致/不可读 ⇒ 显式 FATAL 失败
          // （CS03：失败必须可诊断；CS05：修到根因，不给"看起来成功"的假象）。
          // 2026-10-23（§12.15）：隔离分支用适配器的 `statSize`，同样做字节比对。
          const expectedBytes = Buffer.byteLength(effectiveContent, 'utf-8');
          let readBackBytes: number;
          try {
            readBackBytes = isolated
              ? await isolated.io.statSize(isolated.isolatedPath)
              : statSync(rawPath).size;
          } catch (e) {
            span?.setStatus({
              code: SpanStatusCode.ERROR,
              message: 'read-after-write missing',
            });
            logger.error('项目文件写后回读失败（文件未落地）', {
              projectId,
              path: targetRelative,
              error: e instanceof Error ? e.message : String(e),
            });
            return failResult(
              `写入后回读失败：${targetRelative} 未在项目文件夹落地（${e instanceof Error ? e.message : String(e)}）`,
              ErrorLevel.FATAL
            );
          }
          if (readBackBytes !== expectedBytes) {
            span?.setStatus({
              code: SpanStatusCode.ERROR,
              message: 'read-after-write size mismatch',
            });
            logger.error('项目文件写后回读字节数不一致', {
              projectId,
              path: targetRelative,
              expectedBytes,
              readBackBytes,
            });
            return failResult(
              `写入后回读校验不通过：${targetRelative} 期望 ${expectedBytes} 字节，实际 ${readBackBytes} 字节（写盘未完整落地）`,
              ErrorLevel.FATAL
            );
          }

          logger.info('项目文件已写入（回读校验通过）', {
            projectId,
            path: targetRelative,
            bytes: readBackBytes,
          });

          // P0-1 方案一 1b：交付类文件自动登记为项目「成果」，让成果面板立即可见
          try {
            if (isDeliverablePath(targetRelative)) {
              const { ProjectArtifactStore } =
                await import('@modules/project/ProjectArtifactStore');
              const artifactStore = new ProjectArtifactStore(
                join(resolveDataDir(), 'projects')
              );
              // P34（2026-11-02）：按会话反查持有者 ⇒ 产物绑定到工作项 / 派工。
              // 普通对话（无 running 派工）⇒ 两者皆缺省，行为与改造前一致。
              const owner = await getSessionOwner(context.sessionId ?? '');
              artifactStore.save({
                // 以「write + projectId + 相对路径」为稳定 id，重复写同路径走 upsert 更新
                id: `write:${projectId}:${targetRelative}`,
                projectId,
                kind: 'output',
                sessionId: context.sessionId,
                ...(owner.ticketId ? { workItemId: owner.ticketId } : {}),
                ...(owner.assignmentId
                  ? { assignmentId: owner.assignmentId }
                  : {}),
                title: basename(targetRelative),
                content: targetRelative,
                createdAt: new Date().toISOString(),
              });
            }
          } catch (e) {
            logger.warn('成果自动登记失败', {
              projectId,
              path: targetRelative,
              error: String(e),
            });
          }

          span?.setStatus({ code: SpanStatusCode.OK });
          return createToolResult(
            // 方案六 P2-2：返回绝对沙箱路径 + 字节数，供 AI 落盘后校验（防误报交付）
            // T-⑥14（2026-10-03）：增 `verified:true` / `readBackBytes` —— 由**写后回读校验**
            // 产出（非"写完即报成功"），使"交付声明"自带可核验证据（防"宣称已写但不存在"）。
            JSON.stringify({
              path: targetRelative,
              sandboxPath,
              size: readBackBytes,
              verified: true,
              readBackBytes,
            }),
            {
              newMessages: [
                {
                  role: 'assistant' as const,
                  content: `文件已保存到项目文件夹: ${targetRelative}`,
                },
              ],
            }
          );
        } catch (error) {
          span?.setStatus({
            code: SpanStatusCode.ERROR,
            message: String(error),
          });
          void handleError(error, {
            module: 'tools:write_project_file',
            action: 'execute',
          });
          const msg = error instanceof Error ? error.message : '未知错误';
          logger.error('写入项目文件失败', { error: msg });
          return failResult(`写入文件失败: ${msg}`, ErrorLevel.FATAL);
        } finally {
          span?.end();
        }
      },

      getInfo: function () {
        return {
          name: this.name,
          description: this.description,
          params: this.params,
          requiredAnyOf: this.requiredAnyOf,
          aliases: this.aliases,
          enabled: this.isEnabled(),
          readOnly: this.isReadOnly(),
          destructive: this.isDestructive?.() || false,
          concurrencySafe: this.isConcurrencySafe(),
          deferred: false,
          alwaysLoad: true,
          interruptBehavior: 'block' as const,
          // U-03（2026-11-23）：出参结构进快照
          outputJsonSchema: this.outputJsonSchema,
        };
      },
    };
  }
}
