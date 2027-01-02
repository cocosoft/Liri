/**
 * Speculation 超前执行模块
 *
 * @deprecated B9（2026-12-06）：全仓**无调用点**（`startSpeculation` 仅定义 + 桶再导出）。
 *   保留而非删除（超前执行属关键链路候选，CD07）；若要启用，先补接线、失败边界与门禁。
 */

import { getLogger } from '@openliri/infra/monitoring';
import { getRuntimeConfig, configManager } from '@openliri/infra/config';
import { randomUUID } from 'crypto';
import { join } from 'path';
import {
  IDLE_SPECULATION_STATE,
  type SpeculationState,
  type SpeculationResult,
  SPECULATION_WRITE_TOOLS,
  SAFE_READ_ONLY_TOOLS,
  MAX_SPECULATION_TURNS,
  MAX_SPECULATION_MESSAGES,
} from './types';

const logger = getLogger('promptSuggestion:speculation');

let currentState: SpeculationState = { ...IDLE_SPECULATION_STATE };

/**
 * 获取Speculation临时目录路径
 */
function getOverlayPath(id: string): string {
  const tempDir =
    configManager.env('TEMP') || configManager.env('TMP') || '/tmp';
  return join(tempDir, 'speculation', String(process.pid), id);
}

/**
 * 安全删除叠加层目录
 */
function safeRemoveOverlay(overlayPath: string): void {
  try {
    if (
      getRuntimeConfig<string>('promptSuggestion.debugSpeculation') === 'true'
    ) {
      logger.debug('准备移除叠加层', { overlayPath });
    }
  } catch (error) {
    if (
      getRuntimeConfig<string>('promptSuggestion.debugSpeculation') === 'true'
    ) {
      logger.error('[Speculation] Error removing overlay:', error);
    }
  }
}

/**
 * 判断工具是否为只读操作
 */
export function isToolReadOnly(toolName: string): boolean {
  return SAFE_READ_ONLY_TOOLS.has(toolName);
}

/**
 * 判断工具是否为写入操作
 */
export function isToolWrite(toolName: string): boolean {
  return SPECULATION_WRITE_TOOLS.has(toolName);
}

/**
 * 获取当前Speculation状态
 */
export function getSpeculationState(): SpeculationState {
  return { ...currentState };
}

/**
 * 设置Speculation状态
 */
export function setSpeculationState(state: Partial<SpeculationState>): void {
  currentState = { ...currentState, ...state };
}

/**
 * 重置Speculation状态
 */
export function resetSpeculationState(): void {
  if (currentState.overlayPath) {
    safeRemoveOverlay(currentState.overlayPath);
  }
  currentState = { ...IDLE_SPECULATION_STATE };
}

/**
 * 开始Speculation
 */
export async function startSpeculation(
  suggestion: string,
  messages: unknown[],
  setAppState?: (state: Partial<SpeculationState>) => void
): Promise<SpeculationResult | null> {
  if (currentState.status === 'active') {
    if (
      getRuntimeConfig<string>('promptSuggestion.debugSpeculation') === 'true'
    ) {
      logger.debug('已有活跃推测，跳过');
    }
    return null;
  }

  const id = randomUUID();
  const overlayPath = getOverlayPath(id);

  setSpeculationState({
    status: 'active',
    id,
    suggestion,
    overlayPath,
    writtenPaths: new Set(),
    result: null,
  });

  if (setAppState) {
    setAppState(getSpeculationState());
  }

  if (
    getRuntimeConfig<string>('promptSuggestion.debugSpeculation') === 'true'
  ) {
    logger.info('推测已开始', { id, suggestion, overlayPath });
  }

  const result: SpeculationResult = {
    status: 'incomplete',
    messages: [],
  };

  setSpeculationState({ result });

  return result;
}

/**
 * 中止Speculation
 */
export function abortSpeculation(): void {
  if (currentState.status !== 'active') {
    return;
  }

  if (
    getRuntimeConfig<string>('promptSuggestion.debugSpeculation') === 'true'
  ) {
    logger.info('推测已中止', { id: currentState.id });
  }

  setSpeculationState({ status: 'aborted' });
  resetSpeculationState();
}

/**
 * 接受Speculation结果
 */
export async function acceptSpeculation(): Promise<boolean> {
  if (currentState.status !== 'active' && currentState.status !== 'aborted') {
    return false;
  }

  if (
    getRuntimeConfig<string>('promptSuggestion.debugSpeculation') === 'true'
  ) {
    logger.info('推测已接受', { id: currentState.id });
  }

  setSpeculationState({ status: 'accepted' });
  resetSpeculationState();
  return true;
}

/**
 * 检查是否应该启用Speculation
 */
export function shouldEnableSpeculation(): boolean {
  if (
    getRuntimeConfig<string>('promptSuggestion.debugSpeculation') === 'false'
  ) {
    return false;
  }

  const envOverride = getRuntimeConfig<string>('promptSuggestion.enableSpeculation');
  if (envOverride === 'false' || envOverride === '0') {
    return false;
  }
  if (envOverride === 'true' || envOverride === '1') {
    return true;
  }

  return true;
}

/**
 * 记录写入路径
 */
export function recordWrittenPath(path: string): void {
  if (currentState.status === 'active') {
    currentState.writtenPaths.add(path);
  }
}

/**
 * 检查Speculation是否正在运行
 */
export function isSpeculationActive(): boolean {
  return currentState.status === 'active';
}
