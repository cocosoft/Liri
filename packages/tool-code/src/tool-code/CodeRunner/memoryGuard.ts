/**
 * code_run 子进程内存硬上限（Phase 3）
 *
 * - 默认 512MB（`CODE_MODE_MAX_RSS_MB` 可覆盖；`0` = 关闭上限）；
 * - 仅读子进程 RSS（Linux /proc、macOS ps、Windows tasklist），不依赖平台专有 API；
 * - 超限 ⇒ 由 `runRpcChildProcess` 两阶段 kill 并返回 `MEMORY_LIMIT_EXCEEDED`。
 */

import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_CODE_RUN_MAX_RSS_MB = 512;

export function parseRssKbFromProcStatus(text: string): number | null {
  const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(text);
  if (!match) return null;
  const kb = Number(match[1]);
  return Number.isFinite(kb) ? kb : null;
}

export function parsePsRssKb(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const kb = Number(trimmed);
  return Number.isFinite(kb) ? kb : null;
}

export function parseTasklistRssKb(text: string): number | null {
  const match = /"([\d.,]+)\s*K"/i.exec(text);
  if (!match) return null;
  const kb = Number(match[1]!.replace(/[.,]/g, ''));
  return Number.isFinite(kb) ? kb : null;
}

/**
 * 解析 `CODE_MODE_MAX_RSS_MB`：
 * - 未配置 ⇒ 默认 512；
 * - `0` ⇒ 关闭上限（返回 null）；
 * - 非法 / 负数 ⇒ 回落默认（fail-safe）。
 */
export function resolveCodeRunMaxRssMb(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_CODE_RUN_MAX_RSS_MB;
  }
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || value < 0) {
    return DEFAULT_CODE_RUN_MAX_RSS_MB;
  }
  if (value === 0) return null;
  return Math.max(1, Math.floor(value));
}

/** 读取子进程 RSS（KB）；探测失败 ⇒ null（不误杀） */
export async function readChildRssKb(
  pid: number,
  platform: NodeJS.Platform = process.platform
): Promise<number | null> {
  if (!Number.isFinite(pid) || pid <= 0) return null;
  try {
    if (platform === 'linux') {
      const text = await readFile(`/proc/${pid}/status`, 'utf8');
      return parseRssKbFromProcStatus(text);
    }
    if (platform === 'darwin') {
      const { stdout } = await execFileAsync('ps', [
        '-o',
        'rss=',
        '-p',
        String(pid),
      ]);
      return parsePsRssKb(stdout);
    }
    if (platform === 'win32') {
      const { stdout } = await execFileAsync('tasklist', [
        '/FI',
        `PID eq ${pid}`,
        '/FO',
        'CSV',
        '/NH',
      ]);
      return parseTasklistRssKb(stdout);
    }
    return null;
  } catch {
    // @ignore-catch — 仅监控探测；失败按未知处理（不改变执行结果）
    return null;
  }
}
