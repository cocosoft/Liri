/**
 * 知识编译状态快照持久化（从 KnowledgeCompiler 拆出）。
 * 路径运行时解析，尊重 LIRI_HOME / override 变更。
 */
import { existsSync } from 'fs';
import { readFile, mkdir } from 'fs/promises';
import { dirname, join } from 'path';
import { writeFileAtomic } from '@openliri/infra/utils/atomicFileWrite';
import { getLogger } from '@openliri/infra/monitoring';
import { resolveDataSubDir } from '@openliri/infra/environment';

const logger = getLogger('knowledge:compiler:state');

/** 编译状态记录文件路径（运行时解析） */
export function getCompileStatePath(): string {
  return join(resolveDataSubDir(''), 'knowledge-compile-state.json');
}

/** 编译状态快照 */
export interface CompileState {
  lastCompileAt: number;
  /** 编译轮次版本（K5.3：血缘/快照绑定，每次编译运行 +1） */
  lastVersion?: number;
  /** C4：lint 错误数棘轮基线（只减不增） */
  lintErrorBaseline?: number;
  docs: Record<
    string,
    {
      mtime: number;
      compiledAt: number;
      /** 内容指纹（K5.1：sha1(raw 字节)） */
      digest?: string;
      /** K9：编译时 raw 字节数 */
      size?: number;
      /** K9：上次读取内容算 digest 的时间 */
      digestCheckedAt?: number;
      /** K7：该 raw 编译产出的页面列表 */
      pages?: string[];
    }
  >;
  /** K12：页面所在目录的 mtime 快照（目录 → mtimeMs） */
  pageDirMtimes?: Record<string, number>;
}

/** 持久化编译状态快照（失败只告警不阻断编译） */
export async function saveCompileState(state: CompileState): Promise<void> {
  try {
    const statePath = getCompileStatePath();
    const dir = dirname(statePath);
    if (!existsSync(dir)) {
      await mkdir(dir, { recursive: true });
    }
    await writeFileAtomic(statePath, JSON.stringify(state, null, 2));
  } catch (error) {
    logger.warning('编译状态快照保存失败', { error: String(error) });
  }
}

/**
 * 加载编译状态快照（只读；文件不存在 / 解析失败 ⇒ null）
 * 与 saveCompileState 配对；健康巡检也要读基线，故独立于 Compiler 实例。
 */
export async function readCompileState(): Promise<CompileState | null> {
  try {
    const statePath = getCompileStatePath();
    if (!existsSync(statePath)) return null;
    const raw = await readFile(statePath, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const state: CompileState = {
      lastCompileAt:
        typeof obj.lastCompileAt === 'number' &&
        Number.isFinite(obj.lastCompileAt)
          ? obj.lastCompileAt
          : 0,
      docs:
        obj.docs && typeof obj.docs === 'object' && !Array.isArray(obj.docs)
          ? (obj.docs as CompileState['docs'])
          : {},
    };
    if (
      typeof obj.lastVersion === 'number' &&
      Number.isFinite(obj.lastVersion)
    ) {
      state.lastVersion = obj.lastVersion;
    }
    if (
      typeof obj.lintErrorBaseline === 'number' &&
      Number.isFinite(obj.lintErrorBaseline)
    ) {
      state.lintErrorBaseline = obj.lintErrorBaseline;
    }
    if (
      obj.pageDirMtimes &&
      typeof obj.pageDirMtimes === 'object' &&
      !Array.isArray(obj.pageDirMtimes)
    ) {
      state.pageDirMtimes = obj.pageDirMtimes as Record<string, number>;
    }
    return state;
  } catch {
    // @ignore-catch — 状态快照缺失/损坏时按无状态处理（调用方回退默认值）
    return null;
  }
}
