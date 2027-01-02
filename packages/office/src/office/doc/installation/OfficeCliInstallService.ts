/**
 * OfficeCliInstallService
 * OfficeCLI 安装管理：detect → install → re-detect
 * 安装走官方脚本（Windows install.ps1 / macOS/Linux install.sh），
 * 安装结果为异步后台任务，进度事件按 R08-002 记录（start/fail/complete）
 *
 * 2026-12-19（OFF-13 续）：
 * - 固定版本校验和：设置 `OFFICECLI_INSTALL_SCRIPT_SHA256`（64 位 hex）后，
 *   下载脚本 SHA-256 不匹配即中止执行（不落盘、不启动安装）；未设置时仅记录 SHA-256。
 * - 取消接口：`cancel()` 通过 AbortController 中止下载或终止安装子进程，
 *   状态置为 `failed` 且 `error='安装已取消'`（可重新触发 install）。
 */

import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getRuntimeConfig } from '@openliri/infra/config';
import { GITHUB_RAW_BASE } from '@openliri/infra/constants';
import { getLogger } from '@openliri/kernel/loggerFacade.js';
import { handleError } from '@openliri/infra/error/handleError';
import {
  detectOfficeCLI,
  getVersionConstraint,
} from '../detection/OfficeCLIDetector';
import type { OfficeCLIInfo, OfficeCLIVersionConstraint } from '../types';

const logger = getLogger('doc:installation');

const SCRIPT_DOWNLOAD_TIMEOUT_MS = 30_000;
const SCRIPT_DOWNLOAD_MAX_BYTES = 1024 * 1024;
const INSTALL_RUN_TIMEOUT_MS = 180_000;

/** 安装状态 */
export type OfficeCliInstallState =
  | 'idle' // 未安装 / 已安装但未在安装中
  | 'running' // 安装进行中
  | 'completed' // 上次安装完成
  | 'failed'; // 上次安装失败（含用户取消：error='安装已取消'）

/** OfficeCLI 安装状态转移规则表（唯一转移事实源，2027-01-02 迁移） */
export const OFFICE_CLI_INSTALL_TRANSITIONS: Record<
  OfficeCliInstallState,
  OfficeCliInstallState[]
> = {
  idle: ['running', 'failed'],
  running: ['idle', 'completed', 'failed'],
  completed: ['idle', 'running'],
  failed: ['idle', 'running', 'failed'],
};

/** 安装进度快照（GET /v1/officecli/status 数据源） */
export interface OfficeCliInstallStatus {
  state: OfficeCliInstallState;
  info: OfficeCLIInfo;
  constraint: OfficeCLIVersionConstraint;
  /** 安装进程已启动的时间戳（running/completed/failed 时非空） */
  startedAt: number | null;
  /** 安装结束时间戳（completed/failed 时非空） */
  finishedAt: number | null;
  /** 最近一次安装的错误信息（failed 时非空） */
  error?: string;
}

/** 官方安装脚本 URL（强制 HTTPS，避免明文下载被执行） */
function buildInstallScriptUrl(): string {
  const base = GITHUB_RAW_BASE.replace(/\/+$/, '');
  const scriptName =
    process.platform === 'win32' ? 'install.ps1' : 'install.sh';
  const url = new URL(`${base}/iOfficeAI/OfficeCLI/main/${scriptName}`);
  if (url.protocol !== 'https:') {
    throw new Error(`OfficeCLI 安装脚本必须使用 HTTPS：${url.protocol}`);
  }
  return url.toString();
}

/**
 * 固定版本校验和：若设置了 `OFFICECLI_INSTALL_SCRIPT_SHA256`，则要求下载脚本
 * 的 SHA-256 与之完全一致；格式非法或不匹配均抛错中止安装。
 */
export function assertPinnedInstallScriptChecksum(actualSha256: string): void {
  const expected = getRuntimeConfig<string>('office.installScriptSha256')
    ?.trim()
    .toLowerCase();
  if (!expected) return;
  if (!/^[a-f0-9]{64}$/.test(expected)) {
    throw new Error(
      'OFFICECLI_INSTALL_SCRIPT_SHA256 配置非法：需为 64 位十六进制 SHA-256'
    );
  }
  if (actualSha256.toLowerCase() !== expected) {
    throw new Error(
      `安装脚本 SHA-256 校验失败（期望 ${expected}，实际 ${actualSha256.toLowerCase()}），已中止执行`
    );
  }
}

/**
 * 下载安装脚本到受管临时目录（不再 `irm | iex` / `curl | bash` 远程管道执行）。
 * 返回本地脚本路径与清理函数；超时/超限/非 2xx/校验和不匹配均失败。
 * 控制器由调用方持有，`cancel()` 可中止下载。
 */
async function downloadInstallScript(controller: AbortController): Promise<{
  scriptPath: string;
  cleanup: () => void;
  sha256: string;
}> {
  const url = buildInstallScriptUrl();
  const timer = setTimeout(
    () => controller.abort(),
    SCRIPT_DOWNLOAD_TIMEOUT_MS
  );
  try {
    const response = await fetch(url, {
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`下载安装脚本失败：HTTP ${response.status}`);
    }
    const script = await response.text();
    if (!script.trim()) {
      throw new Error('下载的安装脚本为空');
    }
    if (Buffer.byteLength(script, 'utf-8') > SCRIPT_DOWNLOAD_MAX_BYTES) {
      throw new Error('安装脚本超过大小上限');
    }
    const sha256 = createHash('sha256').update(script).digest('hex');
    assertPinnedInstallScriptChecksum(sha256);
    logger.info('OfficeCLI 安装脚本已下载', {
      url,
      sha256,
      pinned: Boolean(getRuntimeConfig<string>('office.installScriptSha256')),
    });
    const tempDir = mkdtempSync(join(tmpdir(), 'liri-officecli-install-'));
    const scriptPath = join(
      tempDir,
      process.platform === 'win32' ? 'install.ps1' : 'install.sh'
    );
    writeFileSync(scriptPath, script, 'utf-8');
    return {
      scriptPath,
      cleanup: () => {
        try {
          rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // @ignore-catch — 临时安装脚本清理失败不阻塞结果
        }
      },
      sha256,
    };
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error(
        `下载安装脚本超时（${SCRIPT_DOWNLOAD_TIMEOUT_MS / 1000}s）`
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** 用本地脚本构建安装命令（参数数组直传，不经过 shell 管道） */
function buildLocalInstallCommand(scriptPath: string): {
  cmd: string;
  args: string[];
} {
  if (process.platform === 'win32') {
    return {
      cmd: 'powershell',
      args: [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath,
      ],
    };
  }
  return { cmd: 'bash', args: [scriptPath] };
}

/**
 * OfficeCLI 安装管理服务（可实例化；生产使用下方单例）
 */
export class OfficeCliInstallServiceImpl {
  protected state: OfficeCliInstallState = 'idle';
  protected startedAt: number | null = null;
  protected finishedAt: number | null = null;
  protected error: string | undefined = undefined;
  private activeController: AbortController | null = null;
  private cancelRequested = false;

  /** 可覆盖（单测）：检测 OfficeCLI */
  protected async detect(): Promise<OfficeCLIInfo> {
    return detectOfficeCLI();
  }

  /** 可覆盖（单测）：下载并校验安装脚本 */
  protected async downloadScript(controller: AbortController): Promise<{
    scriptPath: string;
    cleanup: () => void;
    sha256: string;
  }> {
    return downloadInstallScript(controller);
  }

  /** 可覆盖（单测）：执行本地安装脚本（受 controller 中止） */
  protected async runScript(
    scriptPath: string,
    controller: AbortController
  ): Promise<void> {
    const { cmd, args } = buildLocalInstallCommand(scriptPath);
    logger.info('OfficeCLI 安装命令就绪（R08 start）', { cmd, scriptPath });

    await new Promise<void>((resolve, reject) => {
      const child = spawn(cmd, args, {
        windowsHide: true,
        stdio: 'pipe',
        shell: false,
        signal: controller.signal,
      });

      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, INSTALL_RUN_TIMEOUT_MS);
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (timedOut) {
          reject(
            new Error(
              `安装脚本超时（${INSTALL_RUN_TIMEOUT_MS / 1000}s），已终止`
            )
          );
        } else if (code === 0) {
          resolve();
        } else {
          reject(
            new Error(
              `安装脚本退出码 ${code}${stderr ? `：${stderr.trim().slice(0, 500)}` : ''}`
            )
          );
        }
      });
    });
  }

  /**
   * 获取当前安装状态（含实时检测结果）
   */
  async getStatus(): Promise<OfficeCliInstallStatus> {
    return {
      state: this.state,
      info: await this.detect(),
      constraint: getVersionConstraint(),
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      error: this.error,
    };
  }

  /**
   * 触发 OfficeCLI 安装（异步后台执行）
   * 幂等：已在安装中时返回当前状态，不重复启动
   */
  async install(): Promise<OfficeCliInstallStatus> {
    if (this.state === 'running') {
      logger.info('OfficeCLI 安装已在进行中，跳过重复触发');
      return await this.getStatus();
    }

    // 已安装且兼容则无需重装（R08-002 skip 事件）
    const info = await this.detect();
    if (info.installed && !info.incompatible) {
      logger.info('OfficeCLI 已安装且版本兼容，跳过安装', {
        version: info.version,
      });
      this.state = 'idle';
      this.error = undefined;
      return await this.getStatus();
    }

    this.state = 'running';
    this.startedAt = Date.now();
    this.finishedAt = null;
    this.error = undefined;
    this.cancelRequested = false;
    const controller = new AbortController();
    this.activeController = controller;
    logger.info('OfficeCLI 安装开始（R08 start）');

    // 异步后台执行，不阻塞 HTTP 响应
    void this.runInstall(controller);
    return this.getStatus();
  }

  /**
   * 取消正在进行的安装（中止下载或终止安装进程）。
   * 未在安装中时为幂等空操作，返回当前状态。
   */
  async cancel(): Promise<OfficeCliInstallStatus> {
    if (this.state !== 'running') {
      return await this.getStatus();
    }
    this.cancelRequested = true;
    this.activeController?.abort();
    this.state = 'failed';
    this.finishedAt = Date.now();
    this.error = '安装已取消';
    logger.info('OfficeCLI 安装已取消（R08 fail/cancelled）');
    return await this.getStatus();
  }

  /**
   * 后台执行安装：下载脚本到本地临时文件 → 超时可控地执行 → re-detect。
   */
  private async runInstall(controller: AbortController): Promise<void> {
    let cleanup: (() => void) | null = null;
    try {
      const prepared = await this.downloadScript(controller);
      cleanup = prepared.cleanup;
      if (this.cancelRequested) {
        this.state = 'failed';
        this.finishedAt = Date.now();
        this.error = '安装已取消';
        return;
      }
      await this.runScript(prepared.scriptPath, controller);
      if (this.cancelRequested) {
        this.state = 'failed';
        this.finishedAt = Date.now();
        this.error = '安装已取消';
        return;
      }

      // re-detect：安装成功后立即检测（新安装的二进制已落盘）
      const recheck = await this.detect();
      if (recheck.installed && !recheck.incompatible) {
        this.state = 'completed';
        this.finishedAt = Date.now();
        logger.info('OfficeCLI 安装完成（R08 complete）', {
          version: recheck.version,
          elapsedMs: Date.now() - (this.startedAt ?? Date.now()),
        });
      } else {
        throw new Error(
          `安装完成但检测失败${recheck.version ? `（版本 ${recheck.version}）` : ''}`
        );
      }
    } catch (err) {
      if (this.cancelRequested) {
        this.state = 'failed';
        this.finishedAt = Date.now();
        this.error = '安装已取消';
        logger.info('OfficeCLI 安装已取消（R08 cancelled）');
        return;
      }
      this.state = 'failed';
      this.finishedAt = Date.now();
      this.error = err instanceof Error ? err.message : String(err);
      logger.error('OfficeCLI 安装失败（R08 fail）', { error: this.error });
      await handleError(err, {
        module: 'doc:installation',
        action: 'install',
      });
    } finally {
      if (this.activeController === controller) {
        this.activeController = null;
      }
      cleanup?.();
    }
  }
}

/** 单例导出 */
export const officeCliInstallService = new OfficeCliInstallServiceImpl();
