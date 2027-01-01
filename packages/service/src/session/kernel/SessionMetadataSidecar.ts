/**
 * #2933：kernel session metadata sidecar。
 *
 * 新会话 metadata（title/workspace/model/moduleType/projectId/owner/tags/archivedAt/
 * section/lastReadAt/temporary 等）写入内核会话目录 `metadata.json`，作为后续移除
 * legacy session.json 读写的前置承载；读取时与既有存储 metadata 合并（sidecar 覆盖）。
 */
import fs from 'fs';
import { join } from 'path';
import type { UnifiedSession } from '../types';

export const SESSION_METADATA_SIDECAR_FILE = 'metadata.json';

export interface SessionMetadataSidecar {
  schemaVersion: 1;
  sessionId: string;
  title?: string;
  type?: string;
  status?: string;
  createdAt: number;
  updatedAt: number;
  lastActivityAt?: number;
  metadata: Record<string, unknown>;
}

export function kernelSidecarSessionDir(
  kernelRoot: string,
  sessionId: string
): string {
  return join(kernelRoot, `s_${encodeURIComponent(sessionId)}`);
}

function sidecarPath(kernelRoot: string, sessionId: string): string {
  return join(
    kernelSidecarSessionDir(kernelRoot, sessionId),
    SESSION_METADATA_SIDECAR_FILE
  );
}

export function writeSessionMetadataSidecar(
  kernelRoot: string,
  session: UnifiedSession
): void {
  try {
    const dir = kernelSidecarSessionDir(kernelRoot, session.id);
    fs.mkdirSync(dir, { recursive: true });
    const payload: SessionMetadataSidecar = {
      schemaVersion: 1,
      sessionId: session.id,
      ...(typeof session.title === 'string' ? { title: session.title } : {}),
      ...(typeof session.type === 'string' ? { type: session.type } : {}),
      ...(typeof session.status === 'string'
        ? { status: session.status }
        : {}),
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      ...(typeof session.lastActivityAt === 'number'
        ? { lastActivityAt: session.lastActivityAt }
        : {}),
      metadata: { ...(session.metadata ?? {}) } as Record<string, unknown>,
    };
    const tmpPath = `${sidecarPath(kernelRoot, session.id)}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf-8');
    fs.renameSync(tmpPath, sidecarPath(kernelRoot, session.id));
  } catch {
    // @ignore-catch — sidecar 属迁移前置增强，失败不阻断旧链写入
    // sidecar 属迁移前置增强，失败不阻断旧链写入主流程
  }
}

export function deleteSessionMetadataSidecar(
  kernelRoot: string,
  sessionId: string
): void {
  try {
    fs.rmSync(sidecarPath(kernelRoot, sessionId), { force: true });
  } catch {
    // @ignore-catch — sidecar 清理失败不阻断删除主流程
    // sidecar 清理失败不阻断删除主流程
  }
}

export function readSessionMetadataSidecar(
  kernelRoot: string,
  sessionId: string
): SessionMetadataSidecar | null {
  try {
    const raw = fs.readFileSync(sidecarPath(kernelRoot, sessionId), 'utf-8');
    const parsed = JSON.parse(raw) as Partial<SessionMetadataSidecar>;
    if (!parsed || parsed.sessionId !== sessionId) return null;
    return {
      schemaVersion: 1,
      sessionId,
      ...(typeof parsed.title === 'string' ? { title: parsed.title } : {}),
      ...(typeof parsed.type === 'string' ? { type: parsed.type } : {}),
      ...(typeof parsed.status === 'string' ? { status: parsed.status } : {}),
      createdAt:
        typeof parsed.createdAt === 'number' ? parsed.createdAt : Date.now(),
      updatedAt:
        typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
      ...(typeof parsed.lastActivityAt === 'number'
        ? { lastActivityAt: parsed.lastActivityAt }
        : {}),
      metadata:
        parsed.metadata && typeof parsed.metadata === 'object'
          ? (parsed.metadata as Record<string, unknown>)
          : {},
    };
  } catch {
    // @ignore-catch — sidecar 损坏/缺失返回 null
    return null;
  }
}

export function listSessionMetadataSidecars(
  kernelRoot: string
): SessionMetadataSidecar[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(kernelRoot, { withFileTypes: true });
  } catch {
    // @ignore-catch — kernelRoot 读取失败返回空列表
    return [];
  }
  const result: SessionMetadataSidecar[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('s_')) continue;
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(entry.name.slice(2));
    } catch {
      // @ignore-catch — 无法解码的目录名跳过
      continue;
    }
    const sidecar = readSessionMetadataSidecar(kernelRoot, sessionId);
    if (sidecar) result.push(sidecar);
  }
  return result;
}

export function mergeSessionSidecarInto(
  session: UnifiedSession,
  sidecar: SessionMetadataSidecar | null | undefined
): UnifiedSession {
  if (!sidecar) return session;
  return {
    ...session,
    ...(sidecar.title !== undefined ? { title: sidecar.title } : {}),
    ...(sidecar.type !== undefined ? { type: sidecar.type as never } : {}),
    ...(sidecar.status !== undefined
      ? { status: sidecar.status as never }
      : {}),
    createdAt: sidecar.createdAt || session.createdAt,
    updatedAt: sidecar.updatedAt || session.updatedAt,
    ...(sidecar.lastActivityAt !== undefined
      ? { lastActivityAt: sidecar.lastActivityAt }
      : {}),
    metadata: {
      ...(session.metadata ?? {}),
      ...sidecar.metadata,
    } as never,
  };
}

export function sidecarToUnifiedSession(
  sidecar: SessionMetadataSidecar
): UnifiedSession {
  return {
    id: sidecar.sessionId,
    type: (sidecar.type ?? 'local') as never,
    title: sidecar.title,
    createdAt: sidecar.createdAt,
    updatedAt: sidecar.updatedAt,
    lastActivityAt: sidecar.lastActivityAt ?? sidecar.updatedAt,
    status: (sidecar.status ?? 'active') as never,
    metadata: { ...sidecar.metadata } as never,
  };
}
