/**
 * 阶段 P3（2026-12-22）：canary 回退编排。
 *
 * 回退顺序（先保留可回退数据，再改路由）：
 * 1) 只读读取新内核事件并反向导出旧 messages.jsonl 投影；
 * 2) 可选备份现有旧投影文件；
 * 3) 临时文件 + rename 原子写回旧投影；
 * 4) 成功后才调用策略存储 disableSession（任一前置步骤失败不改策略）。
 */
import fs from "fs/promises";
import path from "path";
import type { SessionPersistencePort } from "../contracts/sessionPersistenceContract";
import type { SessionCanaryPolicyStore } from "./SessionCanaryPolicy";
import type { LiriEvent } from "../types/events";
import {
  exportKernelEventsToLegacyMessages,
  serializeLegacyMessagesJsonl,
} from "./KernelLegacyExport";
import { readSessionProjectionOverlayFromMetadataFile } from "./SessionMessageProjectionOverlay";

export interface RollbackKernelSessionOptions {
  sessionId: string;
  port: SessionPersistencePort;
  store: SessionCanaryPolicyStore;
  /** 旧投影输出路径（通常为该会话的 messages.jsonl） */
  legacyFilePath: string;
  /** 可选：旧会话 session.json 路径（缺省取 legacyFilePath 同目录 session.json） */
  sessionMetadataPath?: string;
  /** 默认 true：输出前把现有旧投影复制为 `<legacyFilePath>.bak` */
  backupExisting?: boolean;
}

export interface RollbackKernelSessionResult {
  sessionId: string;
  exportedMessages: number;
  outputPath: string;
  backupPath?: string;
  disableList: string[];
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await fs.access(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

export async function rollbackKernelSessionToLegacy(
  options: RollbackKernelSessionOptions,
): Promise<RollbackKernelSessionResult> {
  const { sessionId, port, store, legacyFilePath } = options;

  // 1) 读取事件并派生旧投影（缺失内核会话/格式非法会在此抛错，不触碰策略）
  const reader = await port.openReadOnly(sessionId);
  const events: LiriEvent[] = [];
  try {
    for await (const event of reader.readAll()) events.push(event);
  } finally {
    await reader.close();
  }
  // 回退导出的旧投影必须与旧 UI/新内核读路径同口径应用删除墓碑与编辑覆盖，
  // 否则回退后已删除消息会复活、编辑内容恢复为旧文案。
  const overlay = await readSessionProjectionOverlayFromMetadataFile(
    options.sessionMetadataPath ??
      path.join(path.dirname(legacyFilePath), "session.json"),
  );
  const messages = exportKernelEventsToLegacyMessages(events, overlay);
  const jsonl = serializeLegacyMessagesJsonl(messages);

  // 2) 可选备份现有旧投影
  let backupPath: string | undefined;
  if (options.backupExisting !== false && (await fileExists(legacyFilePath))) {
    backupPath = `${legacyFilePath}.bak`;
    await fs.copyFile(legacyFilePath, backupPath);
  }

  // 3) 原子替换旧投影
  const tmpPath = `${legacyFilePath}.kernel-export.tmp`;
  await fs.writeFile(tmpPath, jsonl, "utf-8");
  await fs.rename(tmpPath, legacyFilePath);

  // 4) 数据已回退成功后才禁用会话的内核路由
  const policy = await store.disableSession(sessionId);
  return {
    sessionId,
    exportedMessages: messages.length,
    outputPath: legacyFilePath,
    ...(backupPath !== undefined ? { backupPath } : {}),
    disableList: policy.disableList,
  };
}
