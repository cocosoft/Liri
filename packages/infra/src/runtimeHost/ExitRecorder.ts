// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * ExitRecorder — 进程退出信息记录（根因 C）
 *
 * 记录进程上次退出码/退出时间/退出原因到 `~/.pyapp/data/last-exit.json`，
 * 启动时读取并输出日志，用于区分"手动/正常退出" vs "崩溃退出"。
 * 崩溃恢复（CrashRecoveryManager）把 RUNNING 会话标记 PAUSED 时，
 * 配合退出记录可判断是否真的发生了异常退出。
 */

import fs from 'fs';
import path from 'path';
import { resolveDataSubDir } from '@openliri/infra/environment';
import { readUtilEnv } from '../utils/envAccess';
import { getLogger } from '@openliri/kernel/loggerFacade';
// 2026-09-30 G2 倒挂收口：预期中断判据已下沉 core 侧（core 层不得引 infra 层，判据零依赖故可共用）
import { isAbortReason } from '@openliri/kernel/abortReason';
const logger = getLogger('core:exit');

export type ExitReason =
  | 'normal'
  | 'graceful'
  | 'uncaughtException'
  | 'unhandledRejection'
  | 'unknown';

export interface ExitRecord {
  code: number;
  reason: ExitReason;
  exitAt: string;
  pid: number;
  /** #2784：启动/重启归因线索（谁拉起/重启了进程） */
  parentPid?: number;
  /** #2913：启动来源/退出触发源（dev watcher / cli / desktop / test 等） */
  triggerSource?: string;
  uptimeMs: number;
  message?: string;
}

/**
 * 异常退出痕迹记录（#57-3）
 * Windows 外部强杀（任务管理器/OOM/断电）不触发任何 Node 退出事件，
 * last-exit.json 与 crash dump 均不产生。下次启动检测到锁文件残留时，
 * 将痕迹持久化到 `~/.pyapp/data/last-abnormal.json`，事后可溯源。
 */
export interface AbnormalExitRecord {
  /** 检测时间（下次启动时） */
  detectedAt: string;
  /** 残留锁文件中的 PID */
  stalePid: number;
  /** 锁文件 mtime（上次启动/最后活动时间） */
  lastLockedAt: string | null;
  /** 最近一次退出记录（null = 从未触发过退出事件，强杀/断电） */
  lastExit: ExitRecord | null;
  /** #2913：当前启动来源与参数线索，用于归因本次异常接管 */
  triggerSource?: string;
  parentPid?: number;
  startupArgv?: string[];
}

/** #2913：解析启动/退出触发源（显式 env 优先，其次识别 dev watcher / test / cli / daemon） */
export function resolveTriggerSource(): string {
  const explicit = readUtilEnv('LIRI_LAUNCH_SOURCE');
  if (explicit && explicit.trim()) return explicit.trim();
  if (
    readUtilEnv('NODE_ENV') === 'test' ||
    process.argv.some((arg) => /(^|[\\/])(vitest|jest|bun-test)/.test(arg))
  ) {
    return 'test';
  }
  if (
    process.argv.some((arg) => arg === '--watch' || arg === '-w') ||
    process.execArgv.some((arg) => arg.includes('--watch'))
  ) {
    return 'dev_watcher';
  }
  if (process.argv.some((arg) => /(^|[\\/])bun(\.exe)?$/.test(arg))) {
    return process.argv.includes('daemon') ? 'bun_daemon' : 'bun';
  }
  if (process.argv.some((arg) => arg.includes('daemon'))) return 'daemon';
  if (process.argv.some((arg) => /electron|tauri/i.test(arg))) return 'desktop';
  return 'cli';
}

/** #2913：读取最近一次异常退出记录（缺失/损坏返回 null） */
export function readLastAbnormalExit(): AbnormalExitRecord | null {
  try {
    const raw = fs.readFileSync(abnormalExitFile(), 'utf-8');
    return JSON.parse(raw) as AbnormalExitRecord;
  } catch {
    // @ignore-catch — 异常退出记录不存在/损坏视为无记录
    return null;
  }
}

function abnormalExitFile(): string {
  return path.join(resolveDataSubDir(''), 'last-abnormal.json');
}

/** 记录异常退出痕迹（覆盖式，保留最近一次，同步写盘保证落盘；filePath 可注入便于测试） */
export function recordAbnormalExit(
  record: AbnormalExitRecord,
  filePath?: string
): void {
  try {
    fs.writeFileSync(
      filePath ?? abnormalExitFile(),
      JSON.stringify(record, null, 2)
    );
  } catch (e) {
    // @ignore-catch — 记录失败不阻断启动，仅告警
    logger.warn('写入异常退出记录失败', { error: String(e) });
  }
}

function exitFile(): string {
  return path.join(resolveDataSubDir(''), 'last-exit.json');
}

/** 记录当前进程退出信息（同步写盘，保证退出前完成） */
export function recordExit(
  reason: ExitReason,
  code: number,
  message?: string
): void {
  try {
    const record: ExitRecord = {
      code,
      reason,
      exitAt: new Date().toISOString(),
      pid: process.pid,
      parentPid: process.ppid,
      triggerSource: resolveTriggerSource(),
      uptimeMs: Math.round(process.uptime() * 1000),
      message,
    };
    fs.writeFileSync(exitFile(), JSON.stringify(record, null, 2));
    recordedPid = process.pid;
  } catch (e) {
    // @ignore-catch — 退出记录失败不阻断退出流程，仅告警
    logger.warn('写入退出记录失败', { error: String(e) });
  }
}

/** 读取上次退出信息；无记录时返回 null */
export function readLastExit(): ExitRecord | null {
  try {
    const raw = fs.readFileSync(exitFile(), 'utf-8');
    return JSON.parse(raw) as ExitRecord;
  } catch {
    // @ignore-catch — 退出记录不存在/损坏视为无记录
    return null;
  }
}

/** 判定上次退出是否为异常（崩溃/非零退出码） */
export function isAbnormalExit(record: ExitRecord): boolean {
  if (record.code !== 0) return true;
  return (
    record.reason === 'uncaughtException' ||
    record.reason === 'unhandledRejection' ||
    record.reason === 'unknown'
  );
}

/** 启动时输出上次退出信息日志，区分正常 vs 崩溃退出 */
export function logStartupContext(): void {
  const last = readLastExit();
  const abnormalSnapshot = readLastAbnormalExit();
  if (!last) {
    logger.info('上次退出记录：无（首次启动或记录已清理）', {
      currentPid: process.pid,
      parentPid: process.ppid,
      triggerSource: resolveTriggerSource(),
      ...(abnormalSnapshot
        ? {
            lastAbnormal: {
              stalePid: abnormalSnapshot.stalePid,
              detectedAt: abnormalSnapshot.detectedAt,
              triggerSource: abnormalSnapshot.triggerSource,
            },
          }
        : {}),
    });
    return;
  }
  const abnormal = isAbnormalExit(last);
  const message = `上次退出信息（${abnormal ? '异常退出' : '正常退出'}）`;
  const abnormalRecord = readLastAbnormalExit();
  if (abnormal) {
    logger.warn(message, {
      reason: last.reason,
      code: last.code,
      exitAt: last.exitAt,
      pid: last.pid,
      parentPid: last.parentPid,
      triggerSource: last.triggerSource,
      uptimeMs: last.uptimeMs,
      ...(abnormalRecord
        ? {
            lastAbnormal: {
              stalePid: abnormalRecord.stalePid,
              detectedAt: abnormalRecord.detectedAt,
              triggerSource: abnormalRecord.triggerSource,
            },
          }
        : {}),
    });
  } else {
    logger.info(message, {
      reason: last.reason,
      code: last.code,
      exitAt: last.exitAt,
      pid: last.pid,
      parentPid: last.parentPid,
      triggerSource: last.triggerSource,
      uptimeMs: last.uptimeMs,
      ...(abnormalRecord
        ? {
            lastAbnormal: {
              stalePid: abnormalRecord.stalePid,
              detectedAt: abnormalRecord.detectedAt,
              triggerSource: abnormalRecord.triggerSource,
            },
          }
        : {}),
    });
  }
}

/**
 * 安装退出监听（main.ts 启动早期调用）
 * - beforeExit：正常/常规退出路径（code 0）
 * - SIGINT/SIGTERM：手动优雅关闭
 * - uncaughtException / unhandledRejection：异常兜底记录
 */
let recordedPid: number | null = null;

export function installExitRecorder(): void {
  process.on('beforeExit', (code) => {
    recordExit(code === 0 ? 'normal' : 'unknown', code);
  });
  // #2784：process.exit() 不触发 beforeExit；无 JS 退出事件的硬杀仍无法记录，
  // 至少保证显式 exit 路径不会留下上一次的陈旧 last-exit.json。
  process.on('exit', (code) => {
    if (recordedPid === process.pid) return;
    recordExit(code === 0 ? 'normal' : 'unknown', code, 'process_exit');
  });
  process.on('SIGINT', () => recordExit('graceful', 0, 'SIGINT'));
  process.on('SIGTERM', () => recordExit('graceful', 0, 'SIGTERM'));
  process.on('uncaughtException', (error: Error) => {
    recordExit('uncaughtException', 1, error?.message ?? String(error));
  });
  process.on('unhandledRejection', (reason: unknown) => {
    // 2026-09-25 §6.8：**预期中断 ≠ 异常退出** —— abort（系统侧中止 / 用户主动停止）产生的
    // rejection 此前被**无条件**记成 `reason:'unhandledRejection', code:1`，于是下次启动就报
    // 「上次退出信息（异常退出）」（实测：一次"删除正在运行的会话"即可留下该痕迹，而进程当时
    // 并未退出）。此处跳过记录即可；**不额外打日志** —— main.ts 的全局 handler 已对该 reason
    // 记 warn，避免同一事件双记（CS03-002 的"不掩盖"由那处日志承担）。
    if (isAbortReason(reason)) return;
    recordExit(
      'unhandledRejection',
      1,
      reason instanceof Error ? reason.message : String(reason)
    );
  });
}
