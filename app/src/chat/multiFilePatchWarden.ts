/**
 * #2911：单轮多文件改动 warden（软引导）。
 *
 * 同一轮工具轮内累计改动 ≥3 个不同文件时，要求模型先输出结构化「原子 patch 分解」自述；
 * 同一轮只提示一次，同一文件多次修改不重复计数，跨轮重置；可通过环境变量关闭/调阈值豁免。
 */

import { configManager } from '@openliri/infra/config';

export const MULTI_FILE_PATCH_WARDEN_DEFAULT_THRESHOLD = 3;

const MUTATING_FILE_TOOLS = new Set([
  'file_write',
  'file_edit',
  'file_delete',
  'write_file',
  'edit_file',
  'write_project_file',
  'write_vfs',
  'apply_patch',
]);

export function resolveMultiFilePatchWardenConfig(): {
  enabled: boolean;
  threshold: number;
} {
  const env = configManager.envSnapshot();
  const rawEnabled = env['MULTI_FILE_PATCH_WARDEN'];
  const enabled = !(
    rawEnabled === '0' ||
    rawEnabled === 'false' ||
    rawEnabled === 'off'
  );
  const parsed = Number(
    env['MULTI_FILE_PATCH_WARDEN_THRESHOLD'] ??
      MULTI_FILE_PATCH_WARDEN_DEFAULT_THRESHOLD
  );
  const threshold =
    Number.isFinite(parsed) && parsed >= 2
      ? Math.floor(parsed)
      : MULTI_FILE_PATCH_WARDEN_DEFAULT_THRESHOLD;
  return { enabled, threshold };
}

/** 提取写工具的目标文件键；无法识别返回 null（不计数） */
export function extractMutatedFileKey(
  toolName: string,
  input: Record<string, unknown>
): string | null {
  if (!MUTATING_FILE_TOOLS.has(toolName)) return null;
  const rawCandidates = [
    input['file_path'],
    input['relativePath'],
    input['path'],
    input['target_file'],
    input['filePath'],
  ];
  const raw = rawCandidates.find(
    (value): value is string =>
      typeof value === 'string' && value.trim().length > 0
  );
  if (!raw) return null;
  const normalizedPath = raw.trim().replace(/\\/g, '/');
  const projectId =
    typeof input['projectId'] === 'string' ? input['projectId'] : '';
  return projectId ? `project:${projectId}:${normalizedPath}` : normalizedPath;
}

export interface MultiFilePatchWardenStatus {
  triggered: boolean;
  files: string[];
  threshold: number;
}

export class MultiFilePatchWarden {
  private turn: number | null = null;
  private files = new Set<string>();
  private prompted = false;

  reset(): void {
    this.turn = null;
    this.files.clear();
    this.prompted = false;
  }

  /** 进入新一轮时清空上一轮的计数与提示标记 */
  beginTurn(turn: number): void {
    if (this.turn === turn) return;
    this.turn = turn;
    this.files.clear();
    this.prompted = false;
  }

  /** 记录一次成功的写文件调用；达到阈值且本轮未提示时返回触发结果 */
  record(
    toolName: string,
    input: Record<string, unknown>,
    turn?: number
  ): MultiFilePatchWardenStatus {
    if (turn !== undefined) this.beginTurn(turn);
    const config = resolveMultiFilePatchWardenConfig();
    if (!config.enabled) {
      return {
        triggered: false,
        files: [...this.files],
        threshold: config.threshold,
      };
    }
    const key = extractMutatedFileKey(toolName, input);
    if (!key) {
      return {
        triggered: false,
        files: [...this.files],
        threshold: config.threshold,
      };
    }
    this.files.add(key);
    if (this.prompted || this.files.size < config.threshold) {
      return {
        triggered: false,
        files: [...this.files],
        threshold: config.threshold,
      };
    }
    this.prompted = true;
    return {
      triggered: true,
      files: [...this.files],
      threshold: config.threshold,
    };
  }

  /** 当前轮已改动文件列表（测试/观测） */
  getFiles(): string[] {
    return [...this.files];
  }
}

export function buildPatchDecompositionPrompt(
  files: readonly string[]
): string {
  const list = files.join(', ');
  return (
    `[原子 patch 分解] 本轮已改动 ${files.length} 个文件（${list}）：` +
    '请先用一段结构化自述列出每个文件的原子改动目的、边界与依赖顺序，再继续后续修改；' +
    '若属于批量重命名等合理批量场景，请说明豁免原因。'
  );
}

const wardenByLoopState = new WeakMap<object, MultiFilePatchWarden>();

export function getMultiFilePatchWarden(
  loopState: object
): MultiFilePatchWarden {
  let warden = wardenByLoopState.get(loopState);
  if (!warden) {
    warden = new MultiFilePatchWarden();
    wardenByLoopState.set(loopState, warden);
  }
  return warden;
}
