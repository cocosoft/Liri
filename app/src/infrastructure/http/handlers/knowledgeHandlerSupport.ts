/**
 * 知识库 HTTP 处理器共享辅助（P2 切片 59 / issue #1814 自 knowledge-handlers.ts 抽出）
 */
import { handleError } from '@openliri/infra/error';
import { globalEventBus } from '@openliri/kernel';
import { getCoreAPI } from '@modules/runtime/api/CoreAPIImpl';

/** 需要 ConverterEngine 转换的二进制文件扩展名 */
// B5-2⑳（2026-10-14）：原为本文件**两处函数级同名副本**（内容逐字相同）⇒ 合一为模块级单一真源
export const ALLOWED_SOURCES = new Set(['chat-save', 'quick-note']);
export const KNOWLEDGE_CONVERT_BINARY_EXTENSIONS = new Set([
  '.docx',
  '.xlsx',
  '.xls',
  '.pptx',
  '.pdf',
  '.epub',
  '.ipynb',
  '.zip',
  '.msg',
  '.rss',
  '.atom',
]);

/**
 * B4（2026-09-08）：HTTP 知识搜索复用共享单例 getKnowledgeRouter()，
 * 不再自建 KnowledgeRouter——此前 KB-SEARCH-REUSE 仅收敛为"模块级私有单例"，
 * 与 AI 工具通道的共享单例构成双实例（双份全量倒排重建 + HTTP 无语义/图谱）。
 * 复用后能力对齐工具通道；语义/图谱由 init.ts 属性注入。
 */

/**
 * KB-SEM（2026-08-27）：发布全局 knowledge:changed 事件，驱动语义索引增量更新。
 * broadcastEvent 仅走 websocket 通知（前端刷新用），进不了 globalEventBus；
 * SemanticIndexUpdater 只订阅 knowledge:changed——此前前端所有写操作都不触发
 * 语义索引更新（事件断链）。此处统一补发全局事件。
 */

export function publishKnowledgeChanged(
  action: 'created' | 'updated' | 'deleted',
  filePath: string
): void {
  globalEventBus.publish('knowledge:changed', { action, filePath });
}

/**
 * B-D1 修复：知识库 baseName 防路径穿越。
 * base 输入框为自由文本（SaveKnowledgeModal 可手动输入），若直接
 * `join(knowledgeRoot, baseName)`，注入 `../../xxx` 可逃逸知识库根目录
 * 写任意位置文件。清洗规则：去掉路径分隔符与 `..`，空值回退 default。
 */
export function sanitizeBaseName(name: string | undefined | null): string {
  const cleaned = (name ?? '')
    .replace(/[\\/]/g, '')
    .replace(/\.\./g, '')
    .trim();
  return cleaned || 'default';
}

/**
 * KB-DOC（2026-08-27）：docPath 相对路径校验——delete/trash/update/batch 等
 * handler 直接 join(knowledgeRoot, docPath) 可被 ../ 逃逸根目录越权读写。
 * resolve 后必须仍在知识库根目录内，否则抛错。
 *
 * KB-DOC-FIX（2026-08-27）：逃逸判断必须段感知——`rel.startsWith('..')` 会误杀
 * 根内合法目录名 `..evil/`（relative 返回 `..evil\x.md` 同样以 `..` 开头）；
 * 仅当 rel 恰为 `..` 或以 `..` + 分隔符开头才是真正逃逸到父目录。
 */
export async function assertDocPathWithin(
  knowledgeRoot: string,
  docPath: string
): Promise<string> {
  const { resolve, relative, isAbsolute, sep } = await import('path');
  const resolved = resolve(knowledgeRoot, docPath);
  const rel = relative(knowledgeRoot, resolved);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
    // 2-1（2026-09-03）：越权拦截统一审计（docPath 逃逸知识库根目录）
    const { logSecurityBlock } =
      await import('@openliri/infra/security/SecurityAuditLogger');
    logSecurityBlock({
      kind: 'unauthorized_path',
      requestedPath: docPath,
      detail: 'docPath 逃逸知识库根目录',
    });
    throw new Error('非法文档路径：逃逸知识库根目录');
  }
  return resolved;
}

// KB-P2-13（2026-08-27）：digest 全量重建 debounce——原每次保存串行 await 全量重建，
// 文档多时保存变慢；合并 500ms 内多次写操作（连续保存/标签/移动）为一次重建
let digestTimer: ReturnType<typeof setTimeout> | null = null;
export function scheduleDigestRebuild(): void {
  if (digestTimer) clearTimeout(digestTimer);
  digestTimer = setTimeout(async () => {
    digestTimer = null;
    try {
      const kops = await getCoreAPI().getKnowledgeOpsPort();
      await kops.rebuildKnowledgeDigest();
    } catch (err) {
      handleError(err, {
        module: 'infrastructure:http:handlers:knowledge-handlers',
        action: 'digestRebuildFailed',
      });
    }
  }, 500);
}
