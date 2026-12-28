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
 * LlamaCppServerManager — llama-server 生命周期管理（Phase 1）
 *
 * 职责：
 *  - 二进制管理：官方预编译 llama-server 下载（锁定版本）、SHA256 校验、解压
 *  - 服务生命周期：子进程拉起、/health 就绪探测、端口接管判断、崩溃退避重启、退出回收
 *  - 状态查询：供 GET /v1/llama/status 与专业配置页面（Phase 3）使用
 *
 * 配置来源优先级：configProvider（config.json llama 段）→ 环境变量 → 默认值
 */
import { exec as nodeExec, execFile, type ChildProcess } from 'child_process';
import { getSpawnImpl } from '@openliri/infra/utils/spawnPort';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  statSync,
  unlinkSync,
  renameSync,
  openSync,
  readSync,
  closeSync,
} from 'fs';
import { basename, extname, join } from 'path';
import { createServer, type Server } from 'net';
import AdmZip from 'adm-zip';
import { configManager } from '@openliri/infra/config';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
import { LOCAL_HTTP_HOST } from '@openliri/kernel';
import {
  resolveLlamaBinaryPath,
  resolveLlamaDir,
  resolveLlamaModelsDir,
} from '@openliri/infra/environment';
import { LlamaServerLogs } from './LlamaServerLogs.js';
import { validateModelsDir } from './LlamaModelsDirGuard.js';
import {
  RESTART_BASE_MS,
  DEFAULT_CONFIG,
  RESTART_MAX_MS,
  execAsync,
  LLAMA_VERSION,
  KV_CACHE_TYPE,
  buildArgs,
  resolveSafeContextWindow,
  defaultConfigProvider,
  resolveDownloadVariant,
  resolveDownloadUrl,
  verifySha256,
} from './llamaCppSupport';
import type {
  LlamaServerConfig,
  LlamaServerStatus,
  LlamaServerStatusInfo,
  HealthProbe,
} from './llamaCppSupport';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('ai:llama');

export {
  LLAMA_VERSION,
  KV_CACHE_TYPE,
  buildArgs,
  resolveSafeContextWindow,
  resolveDownloadVariant,
  resolveDownloadUrl,
  verifySha256,
} from './llamaCppSupport';
export type {
  LlamaServerStatus,
  LlamaKvCacheTier,
  LlamaFlashAttn,
  LlamaServerConfig,
  LlamaServerStatusInfo,
  HealthProbe,
} from './llamaCppSupport';
export {
  validateModelsDir,
  ensureSafeMigrationPath,
} from './LlamaModelsDirGuard.js';

export class LlamaCppServerManager {
  private static instance: LlamaCppServerManager | null = null;

  private config: LlamaServerConfig = { ...DEFAULT_CONFIG };
  private status: LlamaServerStatus = 'stopped';
  private serverProcess: ChildProcess | null = null;
  private lastError: string | null = null;
  private restartCount = 0;
  private shouldRun = false;
  private stopping = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly configProvider: () => Partial<LlamaServerConfig>;
  /**
   * 日志存储门面（大文件拆分 spec §35）：文件路径 / 订阅 / 追加与 fs.watch + 轮询兜底
   * 已外迁 `./LlamaServerLogs.ts`。
   */
  private readonly logs = new LlamaServerLogs();
  /** spawn 子进程 stderr 尾部（失败诊断） */
  private lastStderr = '';
  /** 最近一次健康探测时间（getStatus 节流） */
  private lastHealthProbeAt = 0;
  /** 上次扫描到的 GGUF 列表（模型变更检测） */
  private lastScannedModels: string[] | null = null;
  /** 模型注册同步进行中（防重入） */
  private modelSyncInFlight = false;
  /**
   * 配置级失败标记（模型文件不存在 / 路径不可访问等静态错误）。
   * 一旦置位，onProcessExit 不再触发退避重启（CS03：本地配置错误不是概率可观的外部故障，
   * 反复 spawn + exit code=1 只会产生垃圾日志并重置 K-3 中的 provider 反注册计数器）。
   * 清除条件：用户在 UI 改了 model/modelsDir 并重启 → start() 入口重新评估。
   */
  private _configFailed = false;

  static getInstance(): LlamaCppServerManager {
    if (!LlamaCppServerManager.instance) {
      LlamaCppServerManager.instance = new LlamaCppServerManager();
    }
    return LlamaCppServerManager.instance;
  }

  /** 仅供测试重置单例 */
  static resetInstance(): void {
    LlamaCppServerManager.instance = null;
  }

  /**
   * @param configProvider 配置源（config.json llama 段），可注入便于测试
   */
  constructor(configProvider?: () => Partial<LlamaServerConfig>) {
    this.configProvider = configProvider ?? defaultConfigProvider;
    this.reloadConfig();
    this.logs.initLogFile();
  }

  /** 获取日志文件内容（用于诊断）—— 实现见 `LlamaServerLogs`（spec §35） */
  getLogContent(maxLines = 200): string {
    return this.logs.getLogContent(maxLines);
  }

  /** 获取日志文件当前字节数（用于增量读取）—— 实现见 `LlamaServerLogs` */
  getLogSize(): number {
    return this.logs.getLogSize();
  }

  /** 从指定位置读取增量日志 —— 实现见 `LlamaServerLogs` */
  getLogSincePosition(fromPosition: number): string {
    return this.logs.getLogSincePosition(fromPosition);
  }

  /** 订阅日志实时推送 —— 实现见 `LlamaServerLogs` */
  subscribeLogs(callback: (newContent: string) => void): () => void {
    return this.logs.subscribeLogs(callback);
  }

  /**
   * 保存配置：校验 → 合并 → 持久化到 config.json llama 段 → 重新加载
   * 调用方（配置页面）随后可调 restart() 使生效
   */
  async updateConfig(
    partial: Partial<LlamaServerConfig>
  ): Promise<LlamaServerConfig> {
    // 合并基准 = config.json 事实源（configProvider），而非含环境变量覆盖的内存态——
    // 否则 LLAMA_CPP_PORT/LLAMA_CPP_MODEL 会随 setConfigValue 整体写回被固化到磁盘，
    // 且后续用户改动会被 env 值「顶掉」
    this.reloadConfig();
    const validation = this.validateConfig(partial);
    if (!validation.valid) {
      throw new AppError(
        validation.errors.join('; '),
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'LLAMA_CONFIG_INVALID'
      );
    }

    // v1.1 新增：校验 modelsDir 路径有效性
    if (partial.modelsDir !== undefined) {
      const dirValidation = validateModelsDir(partial.modelsDir);
      if (!dirValidation.valid) {
        throw new AppError(
          dirValidation.errors.join('; '),
          ErrorCategory.EXECUTION,
          ErrorSeverity.HIGH,
          'MODELS_DIR_INVALID'
        );
      }
      // 使用校验后的规范化路径
      if (dirValidation.resolvedPath) {
        partial.modelsDir = dirValidation.resolvedPath;
      }
    }

    const user = this.configProvider() ?? {};
    const merged = { ...user, ...partial };
    const { setConfigValue } = require('@openliri/infra/config') as {
      setConfigValue: (key: string, value: unknown) => void;
    };
    setConfigValue('llama', merged);
    // 重新加载内存态，恢复「环境变量 > config.json > 默认值」的运行时优先级
    this.reloadConfig();
    logger.info('llama.cpp 配置已保存', {
      port: this.config.port,
      model: this.config.model || '(未设置)',
      modelsDir: this.config.modelsDir || '(默认路径)',
    });
    return { ...this.config };
  }

  /** 校验配置：GGUF 存在 / 端口范围 / 数值范围 / 枚举合法性 */
  validateConfig(partial: Partial<LlamaServerConfig>): {
    valid: boolean;
    errors: string[];
  } {
    // P3-2（复杂度清理）：按字段组外移（错误收集**顺序**与文案逐字未变：
    // model → port → gpuLayers → contextWindow → kvCache → threads → batchSize →
    // temperature → topK → topP → repeatPenalty → flashAttn）
    const errors: string[] = [
      ...this.validateModelPath(partial),
      ...this.validateCapacity(partial),
      ...this.validateRuntime(partial),
      ...this.validateSampling(partial),
    ];

    return { valid: errors.length === 0, errors };
  }

  /** 模型路径存在性（P3-2：从 `validateConfig` 外移） */
  private validateModelPath(partial: Partial<LlamaServerConfig>): string[] {
    const errors: string[] = [];
    const model = partial.model ?? this.config.model;
    if (model && !existsSync(model)) {
      errors.push(`GGUF 模型不存在: ${model}`);
    }
    return errors;
  }

  /** 端口 / 显存相关容量（端口范围、GPU 层数、上下文窗口） */
  private validateCapacity(partial: Partial<LlamaServerConfig>): string[] {
    const errors: string[] = [];

    const port = partial.port ?? this.config.port;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      errors.push(`端口无效: ${port}（应为 1-65535）`);
    }

    const gpuLayers = partial.gpuLayers ?? this.config.gpuLayers;
    if (!Number.isInteger(gpuLayers) || gpuLayers < 0) {
      errors.push(`GPU 层数无效: ${gpuLayers}（应为 >= 0 的整数）`);
    }

    const contextWindow = partial.contextWindow ?? this.config.contextWindow;
    if (!Number.isInteger(contextWindow) || contextWindow < 512) {
      errors.push(`上下文窗口无效: ${contextWindow}（应 >= 512）`);
    }

    return errors;
  }

  /** 运行时档位（KV cache 档位、线程数、批大小） */
  private validateRuntime(partial: Partial<LlamaServerConfig>): string[] {
    const errors: string[] = [];

    const kvCache = partial.kvCache ?? this.config.kvCache;
    if (!(kvCache in KV_CACHE_TYPE)) {
      errors.push(`KV cache 档位无效: ${kvCache}（应为 low/medium/high）`);
    }

    const threads = partial.threads ?? this.config.threads;
    if (!Number.isInteger(threads) || threads < 0) {
      errors.push(`线程数无效: ${threads}（应为 >= 0 的整数，0=自动）`);
    }

    const batchSize = partial.batchSize ?? this.config.batchSize;
    if (!Number.isInteger(batchSize) || batchSize < 0) {
      errors.push(`批大小无效: ${batchSize}（应为 >= 0 的整数，0=自动）`);
    }

    const idleSleepSeconds =
      partial.idleSleepSeconds ?? this.config.idleSleepSeconds;
    if (!Number.isInteger(idleSleepSeconds) || idleSleepSeconds < 0) {
      errors.push(
        `空闲休眠秒数无效: ${idleSleepSeconds}（应为 >= 0 的整数，0=关闭）`
      );
    }

    return errors;
  }

  /** 采样参数与 flash-attn（温度、top-k、top-p、repeat-penalty、flash-attn） */
  private validateSampling(partial: Partial<LlamaServerConfig>): string[] {
    const errors: string[] = [];

    const temperature = partial.temperature ?? this.config.temperature;
    if (
      typeof temperature !== 'number' ||
      !Number.isFinite(temperature) ||
      temperature < 0 ||
      temperature > 2
    ) {
      errors.push(`温度无效: ${temperature}（应为 0-2）`);
    }

    const topK = partial.topK ?? this.config.topK;
    if (!Number.isInteger(topK) || topK < 1) {
      errors.push(`top-k 无效: ${topK}（应为 >= 1 的整数）`);
    }

    const topP = partial.topP ?? this.config.topP;
    if (
      typeof topP !== 'number' ||
      !Number.isFinite(topP) ||
      topP < 0 ||
      topP > 1
    ) {
      errors.push(`top-p 无效: ${topP}（应为 0-1）`);
    }

    const repeatPenalty = partial.repeatPenalty ?? this.config.repeatPenalty;
    if (
      typeof repeatPenalty !== 'number' ||
      !Number.isFinite(repeatPenalty) ||
      repeatPenalty < 0
    ) {
      errors.push(`repeat-penalty 无效: ${repeatPenalty}（应 >= 0）`);
    }

    const flashAttn = partial.flashAttn ?? this.config.flashAttn;
    if (flashAttn !== 'off' && flashAttn !== 'on' && flashAttn !== 'auto') {
      errors.push(`flash-attn 无效: ${flashAttn}（应为 off/on/auto）`);
    }

    return errors;
  }

  /** 合并配置：configProvider → 环境变量 LLAMA_CPP_PORT/LLAMA_CPP_MODEL → 默认值 */
  reloadConfig(): void {
    const user = this.configProvider() ?? {};
    const envPort = Number(configManager.env('LLAMA_CPP_PORT'));
    const envModel = configManager.env('LLAMA_CPP_MODEL');
    this.config = {
      host: String(user.host ?? DEFAULT_CONFIG.host),
      port:
        (Number.isFinite(envPort) && envPort > 0
          ? envPort
          : (user.port ?? DEFAULT_CONFIG.port)) ?? DEFAULT_CONFIG.port,
      model: envModel || user.model || DEFAULT_CONFIG.model,
      gpuLayers:
        user.gpuLayers !== undefined
          ? user.gpuLayers
          : DEFAULT_CONFIG.gpuLayers,
      contextWindow:
        user.contextWindow !== undefined
          ? user.contextWindow
          : DEFAULT_CONFIG.contextWindow,
      autoStart:
        user.autoStart !== undefined
          ? user.autoStart
          : DEFAULT_CONFIG.autoStart,
      kvCache: user.kvCache ?? DEFAULT_CONFIG.kvCache,
      idleSleepSeconds:
        user.idleSleepSeconds !== undefined
          ? user.idleSleepSeconds
          : DEFAULT_CONFIG.idleSleepSeconds,
      threads:
        user.threads !== undefined ? user.threads : DEFAULT_CONFIG.threads,
      batchSize:
        user.batchSize !== undefined
          ? user.batchSize
          : DEFAULT_CONFIG.batchSize,
      temperature:
        user.temperature !== undefined
          ? user.temperature
          : DEFAULT_CONFIG.temperature,
      topK: user.topK !== undefined ? user.topK : DEFAULT_CONFIG.topK,
      topP: user.topP !== undefined ? user.topP : DEFAULT_CONFIG.topP,
      repeatPenalty:
        user.repeatPenalty !== undefined
          ? user.repeatPenalty
          : DEFAULT_CONFIG.repeatPenalty,
      seed: user.seed !== undefined ? user.seed : DEFAULT_CONFIG.seed,
      noMmap: user.noMmap !== undefined ? user.noMmap : DEFAULT_CONFIG.noMmap,
      mlock: user.mlock !== undefined ? user.mlock : DEFAULT_CONFIG.mlock,
      flashAttn: user.flashAttn ?? DEFAULT_CONFIG.flashAttn,
      modelsDir:
        user.modelsDir !== undefined && user.modelsDir !== null
          ? user.modelsDir
          : DEFAULT_CONFIG.modelsDir,
    };
  }

  getConfig(): LlamaServerConfig {
    return { ...this.config };
  }

  /** 扫描用户 GGUF 模型目录（*.gguf），并纳入配置的模型路径（若在扫描目录之外） */
  scanModels(): string[] {
    const modelsRoot = this.config.modelsDir
      ? resolveLlamaModelsDir(this.config.modelsDir)
      : resolveLlamaModelsDir();
    const result = new Set<string>();
    try {
      if (existsSync(modelsRoot)) {
        for (const f of readdirSync(modelsRoot)) {
          if (f.toLowerCase().endsWith('.gguf')) {
            result.add(join(modelsRoot, f));
          }
        }
      }
    } catch (err) {
      void handleError(err, {
        module: 'ai:llama',
        action: 'scanModels',
        context: { dir: modelsRoot },
      });
    }
    // 配置的 model 若指向扫描目录之外的 GGUF，也纳入列表，
    // 避免「服务能启动但该模型不出现在列表/无法被路由」
    const { model } = this.config;
    if (model && model.toLowerCase().endsWith('.gguf') && existsSync(model)) {
      result.add(model);
    }
    return [...result].sort();
  }

  /** 汇总状态信息 */
  async getStatus(): Promise<LlamaServerStatusInfo> {
    this.reloadConfig();
    const binaryPath = resolveLlamaBinaryPath();
    const models = this.scanModels();
    this.maybeResyncModels(models);

    // 运行时健康探测（节流 3s）：仅接管模式（无进程句柄、外部进程可能被杀）需要；
    // 2026-12-25：本实例托管子进程时退出事件已收敛状态，且 /health 请求会唤醒
    // sleeping 的 llama-server（重新加载 15GB 模型），故不再轮询探测。
    if (
      this.status === 'running' &&
      !this.serverProcess &&
      Date.now() - this.lastHealthProbeAt > 3000
    ) {
      this.lastHealthProbeAt = Date.now();
      const probe = await this.isServerRunning();
      if (!probe.reachable && !this.serverProcess) {
        this.status = 'stopped';
        this.lastError = 'llama-server 已停止（端口不可达）';
        logger.warning(this.lastError);
      }
    }

    // 根据配置决定返回的 modelsDir
    const modelsDir = this.config.modelsDir
      ? resolveLlamaModelsDir(this.config.modelsDir)
      : resolveLlamaModelsDir();

    return {
      status: this.status,
      version: LLAMA_VERSION,
      binaryExists: existsSync(binaryPath),
      binaryPath,
      running: this.status === 'running',
      host: this.config.host,
      port: this.config.port,
      model: this.config.model,
      modelsDir,
      models,
      lastError: this.lastError,
      restartCount: this.restartCount,
    };
  }

  /** GGUF 列表变化时触发模型注册同步（防重入、幂等；无模型时无需同步） */
  private maybeResyncModels(models: string[]): void {
    if (models.length === 0) return;
    if (this.modelSyncInFlight || this.status !== 'running') return;
    if (
      this.lastScannedModels &&
      this.sameModelList(this.lastScannedModels, models)
    ) {
      return;
    }
    this.lastScannedModels = models;
    this.modelSyncInFlight = true;
    void (async () => {
      try {
        // 直接调用同模块 syncLlamaModelsToRegistry（不反向 import registerLlamaCppProvider，
        // 避免 registerLlamaCppProvider → LlamaCppServerManager → registerLlamaCppProvider 循环依赖）
        await syncLlamaModelsToRegistry();
      } catch (err) {
        // 非关键路径：同步失败不影响状态查询
        void handleError(err, { module: 'ai:llama', action: 'resyncModels' });
      } finally {
        this.modelSyncInFlight = false;
      }
    })();
  }

  private sameModelList(a: string[], b: string[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  // ============================================================
  // 二进制管理
  // ============================================================

  /** 确保二进制存在；缺失时下载+校验+解压 */
  async ensureBinary(): Promise<void> {
    const binaryPath = resolveLlamaBinaryPath();
    if (existsSync(binaryPath)) return;

    this.status = 'downloading';
    logger.info(`llama-server 二进制缺失，开始下载（${LLAMA_VERSION}）`);
    try {
      await this.downloadBinary();
      if (!existsSync(binaryPath)) {
        throw new Error(`下载解压后未找到二进制: ${binaryPath}`);
      }
      logger.info('llama-server 二进制就绪');
    } catch (err) {
      this.status = 'error';
      this.lastError = (err as Error).message;
      await handleError(err, {
        module: 'ai:llama',
        action: 'ensureBinary',
        context: { binaryPath },
      });
      throw err;
    }
  }

  /** 下载官方 zip → SHA256 校验（清单提供时）→ 解压到 llama 目录 */
  private async downloadBinary(): Promise<void> {
    const url = resolveDownloadUrl();
    const llamaDir = resolveLlamaDir();
    mkdirSync(llamaDir, { recursive: true });

    logger.info(`下载 llama.cpp ${LLAMA_VERSION}: ${url}`);
    const res = await fetch(url, {
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      throw new Error(`下载失败 HTTP ${res.status}: ${url}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    logger.debug(`下载完成 ${buf.length} bytes`);

    // SHA256 校验：按平台变体登记期望值时强校验；未登记时记录实际值（首次接入）
    const variant = resolveDownloadVariant();
    verifySha256(
      buf,
      EXPECTED_SHA256[LLAMA_VERSION]?.[variant],
      `${LLAMA_VERSION}-${variant}`
    );

    // 解压：按实际包格式分发——Windows 官方资产为 .zip（AdmZip），
    // Linux/macOS 官方资产为 .tar.gz（系统 tar）。用魔数嗅探而非平台判断，
    // 避免测试 mock 与真实平台格式耦合。
    if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
      await this.extractTarGz(buf, llamaDir);
    } else {
      const zip = new AdmZip(buf);
      zip.extractAllTo(llamaDir, true);
      const binaryPath = resolveLlamaBinaryPath();
      if (!existsSync(binaryPath)) {
        // 兼容带顶层目录的历史 zip：将 zip 内文件全部提升到 llama 目录根
        for (const e of zip.getEntries()) {
          if (e.isDirectory) continue;
          const name = e.entryName.split('/').pop();
          if (!name) continue;
          writeFileSync(join(llamaDir, name), e.getData());
        }
      }
    }
    if (!existsSync(resolveLlamaBinaryPath())) {
      throw new Error(
        `解压后未找到 llama-server 可执行文件: ${resolveLlamaBinaryPath()}`
      );
    }
  }

  /** 解压 tar.gz（Linux/macOS 官方资产）：临时解压到子目录后扁平化到 llama 目录根 */
  private async extractTarGz(buf: Buffer, destDir: string): Promise<void> {
    const stamp = Date.now();
    const tmpTar = join(destDir, `.llama-${stamp}.tar.gz`);
    const tmpDir = join(destDir, `.extract-${stamp}`);
    writeFileSync(tmpTar, buf);
    mkdirSync(tmpDir, { recursive: true });
    try {
      await new Promise<void>((resolve, reject) => {
        execFile('tar', ['-xzf', tmpTar, '-C', tmpDir], (err) =>
          err ? reject(new Error(`tar 解压失败: ${err.message}`)) : resolve()
        );
      });
      this.flattenDirTo(tmpDir, destDir);
    } finally {
      rmSync(tmpTar, { force: true });
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  /** 递归将目录下全部文件（含嵌套子目录）扁平化提升到目标目录（与 zip 提升逻辑对齐） */
  private flattenDirTo(dir: string, destDir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) {
        this.flattenDirTo(p, destDir);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        writeFileSync(join(destDir, entry.name), readFileSync(p));
      }
    }
  }

  // ============================================================
  // 服务生命周期
  // ============================================================

  /**
   * 检测端口是否可用（TCP bind 试探）。
   * 返回 true = 端口空闲可用，false = 被占用
   */
  static async checkPortAvailable(
    host: string,
    port: number
  ): Promise<boolean> {
    return new Promise((resolve) => {
      const srv: Server = createServer();
      srv.once('error', () => {
        resolve(false);
      });
      srv.once('listening', () => {
        srv.close(() => resolve(true));
      });
      srv.listen(port, host);
    });
  }

  /**
   * 探测 llama-server /health。
   * 校验响应体为 {"status":"ok"}——仅凭 HTTP 200 会把占用同一端口的其它服务误判为 llama-server
   */
  async isServerRunning(): Promise<HealthProbe> {
    const { host, port } = this.config;
    try {
      const res = await fetch(`http://${host}:${port}/health`, {
        signal: AbortSignal.timeout(1500),
      });
      if (!res.ok) return { reachable: false, port };
      const data = (await res.json().catch(() => null)) as {
        status?: string;
      } | null;
      const reachable = data?.status === 'ok';
      return { reachable, port };
    } catch {
      return { reachable: false, port };
    }
  }

  /**
   * 启动服务：确保二进制 → 若端口已有 llama-server 则接管（不重复拉起）→ 否则 spawn
   */
  async start(): Promise<void> {
    this.reloadConfig();
    // 配置变更可能改了 model 路径，清零上一次的配置级失败标记
    this._configFailed = false;
    if (this.serverProcess) return; // 已在运行（本进程管理）

    await this.ensureBinary();
    const probe = await this.isServerRunning();
    if (probe.reachable) {
      // 外部 llama-server 已在该端口运行 → 直接接管
      this.status = 'running';
      this.shouldRun = true;
      logger.info(`检测到端口 ${this.config.port} 已有 llama-server，直接接管`);

      // 校验外部 llama-server 的 n_ctx 是否与 Liri 配置一致
      // 不一致时 warn（不强制重启，避免打断用户手动调试中的服务）
      const externalNctx = await probeLlamaNctx(
        this.config.host,
        this.config.port
      );
      const expectedNctx = this.config.contextWindow;
      if (externalNctx !== null && externalNctx !== expectedNctx) {
        logger.warning(
          `外部 llama-server 的 n_ctx=${externalNctx} 与 Liri 配置 contextWindow=${expectedNctx} 不一致。` +
            `该外部服务可能由用户手动启动，参数未走 Liri 配置链。` +
            `如需 Liri 接管配置：先停止外部 llama-server，再通过设置页重启。`
        );
      }
      return;
    }

    const { model } = this.config;
    if (!model) {
      this.status = 'error';
      this._configFailed = true;
      this.lastError = '未配置 GGUF 模型（请先指定模型路径）';
      logger.warning(this.lastError);
      return;
    }

    // CS03：启动前 fs.stat 验证模型文件。本地文件不存在/不可访问是配置级错误，
    // 不是概率可观的外部故障 → 置位 _configFailed 后直接返回，onProcessExit 不再退避重试。
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(model);
      if (!st.isFile()) {
        throw new Error(`不是常规文件: ${model}`);
      }
      if (st.size === 0) {
        throw new Error(`GGUF 文件为空（0 bytes）: ${model}`);
      }
    } catch (statErr) {
      this._configFailed = true;
      this.status = 'error';
      const msg = statErr instanceof Error ? statErr.message : String(statErr);
      this.lastError = `GGUF 模型不可访问，已停止尝试启动：${msg}`;
      logger.error(this.lastError, { model });
      return;
    }

    // AC-3 根因修复（运行时第二道防线·魔数校验）：
    // 事故复盘：CDN 返回的 JSON 错误体（139 字节，如"参数错误：文件路径不能为空"）
    // 曾被当作模型文件落盘，stat.size===0 判断对其无效 → llama-server 启动崩溃后退避
    // 重试 21 次。与下载链路 _verifyFile 的 GGUF 魔数校验对齐，启动前读 4 字节魔数，
    // 非 'GGUF' 一律判为配置级失败，置位 _configFailed，onProcessExit 不再退避重试。
    {
      let fd: number | null = null;
      let magic = '';
      try {
        fd = openSync(model, 'r');
        const buf = Buffer.alloc(4);
        const bytesRead = readSync(fd, buf, 0, 4, 0);
        magic = bytesRead >= 1 ? buf.toString('ascii', 0, bytesRead) : '';
      } catch (magicErr) {
        // 读魔数失败本身 = 文件不可读/权限错误 → 按配置级失败处理（和 stat 抛错一致）
        this._configFailed = true;
        this.status = 'error';
        const msg =
          magicErr instanceof Error ? magicErr.message : String(magicErr);
        this.lastError = `GGUF 模型文件读取失败（魔数校验前），已停止尝试启动：${msg}`;
        logger.error(this.lastError, { model });
        if (fd !== null) {
          try {
            closeSync(fd);
          } catch {
            /* @ignore-catch fd 已损坏，close 失败不计入错误 */
          }
        }
        return;
      } finally {
        if (fd !== null) {
          try {
            closeSync(fd);
          } catch {
            /* @ignore-catch close 失败不影响主流程 */
          }
        }
      }
      if (magic !== 'GGUF') {
        this._configFailed = true;
        this.status = 'error';
        this.lastError =
          `GGUF 魔数校验失败：文件头为 ${JSON.stringify(magic)}（预期 "GGUF"），` +
          `文件不是合法的 GGUF 模型（常见原因：下载源返回了 JSON 错误响应、文件后缀被手动修改、文件截断）。` +
          `已停止尝试启动，_configFailed=true 防止 onProcessExit 退避重试。请通过模型管理重新下载或更换正确的 GGUF 文件。`;
        logger.error('GGUF 魔数校验失败，配置级熔断停止启动', {
          model,
          actualMagic: JSON.stringify(magic),
          fileSizeBytes: st.size,
          hint: '可手动通过 `file` 命令或前 4 字节 `xxd -l 4` 验证；AC-3 同事故 2026-08-20 139 字节 JSON 错误体场景。',
        });
        return;
      }
      logger.debug('GGUF 魔数校验通过（运行时第二道防线）', { model, magic });
    }

    // 上下文窗口安全校验：检测并警告/自动调整不合理的值
    const ctxCheck = resolveSafeContextWindow(model, this.config.contextWindow);
    if (ctxCheck.autoAdjusted) {
      logger.warn('contextWindow 配置不合理，已自动调整', {
        original: this.config.contextWindow,
        adjusted: ctxCheck.recommended,
        reason: ctxCheck.reason,
        model,
      });
      this.config.contextWindow = ctxCheck.recommended;
    } else {
      logger.info('contextWindow 校验通过', {
        contextWindow: this.config.contextWindow,
        reason: ctxCheck.reason,
      });
    }

    const portAvailable = await LlamaCppServerManager.checkPortAvailable(
      this.config.host,
      this.config.port
    );
    if (!portAvailable) {
      this.status = 'error';
      this.lastError = `端口 ${this.config.port} 被其他程序占用，请更换端口或释放该端口`;
      logger.error(this.lastError, {
        host: this.config.host,
        port: this.config.port,
      });
      return;
    }

    this.status = 'starting';
    this.shouldRun = true;
    this.stopping = false;
    this.lastStderr = '';
    const args = buildArgs(this.config);
    logger.info(
      `拉起 llama-server: ${resolveLlamaBinaryPath()} ${args.join(' ')}`
    );
    // stdio 捕获 stderr/stdout 尾部：llama-server 缺 DLL / 参数非法时，失败原因可追溯
    this.serverProcess = getSpawnImpl()(resolveLlamaBinaryPath(), args, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.serverProcess.stderr?.on('data', (d: Buffer) => {
      const text = d.toString();
      this.lastStderr = (this.lastStderr + text).slice(-2000);
      this.logs.appendLog('stderr', text);
    });
    this.serverProcess.stdout?.on('data', (d: Buffer) => {
      this.logs.appendLog('stdout', d.toString());
    });
    this.serverProcess.on('exit', (code, signal) => {
      this.serverProcess = null;
      void this.onProcessExit(code, signal);
    });
    this.serverProcess.on('error', (err) => {
      this.status = 'error';
      this.lastError = `${err.message}${this.lastStderr ? `: ${this.lastStderr.trim()}` : ''}`;
      void handleError(err, { module: 'ai:llama', action: 'spawn' });
    });

    // 就绪探测（最多 60s，500ms 间隔）
    // 2026-12-25 修复：isServerRunning() 返回 { reachable, port } 对象，旧代码
    // `if (await this.isServerRunning())` 恒 truthy ⇒ spawn 后第一次探测就误报就绪；
    // 必须判定 `.reachable`，并给 8GB 级 CPU 模型留足加载时间（真机 ~12s）。
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const probe = await this.isServerRunning();
      if (probe.reachable) {
        this.status = 'running';
        logger.info('llama-server 就绪');
        return;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    this.status = 'error';
    this.lastError = this.lastStderr
      ? `llama-server 启动失败: ${this.lastStderr.trim()}`
      : 'llama-server 启动超时（60s 内未就绪）';
    logger.warning(this.lastError);
  }

  /** 停止服务（回收子进程） */
  async stop(): Promise<void> {
    this.shouldRun = false;
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const proc = this.serverProcess;
    this.serverProcess = null;
    if (proc) {
      proc.kill();
      logger.info('llama-server 已停止');
    }
    this.status = 'stopped';
    this.restartCount = 0;
  }

  /**
   * 强制杀掉所有 llama-server 进程（用于卡死/无响应时的恢复手段）
   * 与 stop() 不同：
   * - stop() 只回收本管理器 spawn 的子进程
   * - forceKill() 杀掉系统中所有 llama-server 进程，确保彻底清理
   */
  async forceKill(): Promise<{ killed: number; pids: number[] }> {
    logger.warn('执行 forceKill：强制终止所有 llama-server 进程');

    // 1. 先尝试优雅停止本管理器管理的进程
    this.shouldRun = false;
    this.stopping = true;
    const proc = this.serverProcess;
    this.serverProcess = null;
    if (proc) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // SIGKILL 在 Windows 不支持，用 taskkill
      }
    }

    // 2. 杀掉系统中所有 llama-server 进程
    const pids: number[] = [];
    try {
      if (process.platform === 'win32') {
        // Windows: 用 taskkill 强制终止
        const { stdout } = await execAsync(
          'taskkill /F /IM llama-server.exe /T 2>&1',
          { encoding: 'utf-8' }
        );
        logger.info('taskkill 执行结果', { output: stdout });
      } else {
        // Unix: 用 pkill -9
        await execAsync('pkill -9 -f llama-server', { encoding: 'utf-8' });
      }
    } catch (e) {
      logger.warn('forceKill 执行异常', {
        error: e instanceof Error ? e.message : String(e),
      });
    }

    // 3. 等待进程完全退出
    await new Promise((r) => setTimeout(r, 1000));

    // 4. 验证清理结果
    const remaining = await this.countLlamaProcesses();
    logger.info('forceKill 完成', {
      remainingProcesses: remaining,
    });

    this.status = 'stopped';
    this.restartCount = 0;
    this.lastError = null;

    return { killed: remaining === 0 ? 0 : remaining, pids };
  }

  /** 统计当前系统中 llama-server 进程数 */
  private async countLlamaProcesses(): Promise<number> {
    try {
      if (process.platform === 'win32') {
        const { stdout } = await execAsync(
          'tasklist /FI "IMAGENAME eq llama-server.exe" /NH 2>&1',
          { encoding: 'utf-8' }
        );
        return stdout.includes('llama-server') ? 1 : 0;
      }
      const { stdout } = await execAsync('pgrep -f llama-server || true', {
        encoding: 'utf-8',
      });
      return stdout.trim() ? stdout.trim().split('\n').length : 0;
    } catch {
      return 0;
    }
  }

  /** 杀掉后自动重启服务 */
  async forceKillAndRestart(): Promise<void> {
    await this.forceKill();
    await this.start();
  }

  /** 应用配置并重启（Phase 3 配置页面「应用并重启」入口） */
  async restart(): Promise<void> {
    await this.stop();
    this.status = 'stopped';
    await this.start();
  }

  /**
   * 子进程退出回调。
   * 分支策略（CS03）：
   *  - 配置级失败（_configFailed）：直接 shouldRun=false，永不退避重试
   *  - 用户主动停止（stopping=true / shouldRun=false）：直接 return
   *  - 进程意外崩溃（code≠0 / signal≠null 但 _configFailed=false）：维持现有指数退避重启（2s→4s→…→30s）
   */
  private async onProcessExit(
    code: number | null,
    signal: string | null
  ): Promise<void> {
    // 配置级失败：本地文件不存在 / 参数非法等静态错误 — 退避重试毫无意义，直接放弃
    if (this._configFailed) {
      this.shouldRun = false;
      logger.error(
        'llama-server 配置级失败已确认，停止自动重试。请在设置页修正模型路径或文件权限后手动重启',
        { lastError: this.lastError }
      );
      return;
    }
    if (this.stopping || !this.shouldRun) return;
    this.status = 'error';
    this.lastError = `llama-server 退出 code=${code} signal=${signal}${this.lastStderr ? `: ${this.lastStderr.trim()}` : ''}`;
    logger.warning(this.lastError, { code, signal });

    this.restartCount += 1;
    const delay = Math.min(
      RESTART_BASE_MS * 2 ** (this.restartCount - 1),
      RESTART_MAX_MS
    );
    logger.info(
      `llama-server 将在 ${delay}ms 后重启（第 ${this.restartCount} 次）`
    );
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.start().catch((err) => {
        void handleError(err, { module: 'ai:llama', action: 'restartOnExit' });
      });
    }, delay);
  }
}

/**
 * llama.cpp provider 类型标识（与 `providers` 表 `provider_type` 一致）。
 *
 * **唯一真源**（硬编码治理「同名常量」B3-2）：原于本文件与 `registerLlamaCppProvider.ts`
 * **各写一份** ⇒ 后者改从本文件导入（其**本就已**导入本模块 ⇒ **零新增依赖方向**）。
 * 注：provider 类型的**全集**另见 `ai/providers/ProviderManager.ts` 的联合类型 —— 未来若统一，
 * 本常量应随之收编，届时以 union 为唯一真源。
 */
export const LLAMACPP_PROVIDER_TYPE = 'llamacpp' as const;

/**
 * 从 llama-server 服务端探测真实 n_ctx（--ctx-size 实际值）
 * llama.cpp 的可用窗口由启动参数决定，DB 应跟随服务端真实值而非配置抄写。
 */
export async function probeLlamaNctx(
  host: string,
  port: number
): Promise<number | null> {
  try {
    const res = await fetch(`http://${host}:${port}/props`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      default_generation_settings?: { n_ctx?: number };
    };
    const nctx = data.default_generation_settings?.n_ctx;
    return typeof nctx === 'number' && nctx > 0 ? nctx : null;
  } catch {
    return null;
  }
}

/**
 * 将 GGUF 目录扫描到的模型同步注册到 model_registry（幂等）。
 * 遵循 model-usage.md：DB 唯一事实源，经 ModelPricingService.upsertPricing 写入，
 * 不手写 SQL；完成后刷新 ModelRegistry 缓存与 ModelRouter UUID 缓存。
 * 本函数与 llamaCppServerManager 同模块定义，供 maybeResyncModels 与
 * registerLlamaCppProvider 共用（避免反向 import 造成循环依赖）。
 * @returns 本次新增注册的模型数
 */
export async function syncLlamaModelsToRegistry(): Promise<number> {
  try {
    const status = await llamaCppServerManager.getStatus();
    if (!status.running) return 0;

    const { getProviderManager } = await import('@modules/ai');
    const providerManager = getProviderManager();
    await providerManager.initialize();
    const provider = (await providerManager.listProviders()).find(
      (p) => p.providerType === LLAMACPP_PROVIDER_TYPE
    );
    if (!provider) return 0;
    const providerId = provider.id;
    // 主动探测：从服务端 /props 获取真实 n_ctx（llama-server 实际 --ctx-size），
    // 探测失败回退 llama 配置值。DB 跟随服务端真实值，消除"配置改了 DB 不跟随"脱节。
    const probedNctx = await probeLlamaNctx(
      status.host || LOCAL_HTTP_HOST,
      status.port
    );
    const contextWindow =
      probedNctx ?? llamaCppServerManager.getConfig().contextWindow;

    const { modelPricingService } = await import('@modules/ai');
    await modelPricingService.initialize();

    let registered = 0;
    let updated = 0;
    for (const ggufPath of status.models) {
      const ext = extname(ggufPath);
      if (ext.toLowerCase() !== '.gguf') continue;
      const modelId = basename(ggufPath, ext);
      if (!modelId) continue;

      const existing = await modelPricingService.getPricing(modelId);
      if (existing) {
        if (existing.providerId === providerId) {
          // 已注册且归属本 provider：若 context_window 与当前服务端不一致则更新，
          // 消除"服务端 --ctx-size 已变、DB 仍旧值"的脱节（无需手动同步）
          if (existing.contextWindow !== contextWindow) {
            await modelPricingService.upsertPricing({
              modelId,
              contextWindow,
              inputCostPerMillion: existing.inputCostPerMillion,
              outputCostPerMillion: existing.outputCostPerMillion,
            });
            updated++;
          }
          continue;
        }
        logger.warning(
          `模型 ${modelId} 已被其他 provider 占用，跳过 GGUF 注册`
        );
        continue;
      }

      await modelPricingService.upsertPricing({
        modelId,
        displayName: modelId,
        providerId,
        contextWindow,
        maxOutputTokens: 8192,
        // 仅写入合法 ModelCapability 枚举值（'chat' 非法会被 loadModelsFromDb 静默过滤）
        capabilities: ['streaming'],
        inputCostPerMillion: 0,
        outputCostPerMillion: 0,
      });
      registered++;
    }

    // 真实化对账：删除归属本 provider 但本地已不存在的模型（与 Ollama 同步一致）
    let removed = 0;
    const localModelIds = new Set(
      status.models
        .filter((p) => extname(p).toLowerCase() === '.gguf')
        .map((p) => basename(p, extname(p)))
        .filter((m) => m)
    );
    const allModels = await modelPricingService.getAllPricing();
    for (const m of allModels) {
      if (m.providerId === providerId && !localModelIds.has(m.modelId)) {
        if (await modelPricingService.deleteModelById(m.id)) removed++;
      }
    }

    if (registered > 0 || updated > 0 || removed > 0) {
      const { ModelRegistry } = await import('@modules/ai');
      ModelRegistry.getInstance()
        .refreshDbPricing()
        .catch((er: unknown) => {
          // @ignore-catch: 非关键缓存刷新
          logger.warning('refreshDbPricing 失败(llama sync)', {
            error: (er as Error).message,
          });
        });
      const { modelRouter } = await import('@modules/ai/modelRouter.js');
      modelRouter.invalidateUuidCache().catch((er: unknown) => {
        // @ignore-catch: 非关键缓存刷新
        logger.warning('invalidateUuidCache 失败(llama sync)', {
          error: (er as Error).message,
        });
      });
      if (updated > 0) {
        logger.info(
          `已同步 ${updated} 个 GGUF 模型 context_window（跟随服务端 n_ctx=${contextWindow}）`
        );
      }
      if (registered > 0) {
        logger.info(`已同步 ${registered} 个 GGUF 模型到 model_registry`);
      }
      if (removed > 0) {
        logger.info(`已清理 ${removed} 个本地已不存在的 GGUF 模型记录`);
      }
    }
    return registered;
  } catch (err) {
    await handleError(err, {
      module: 'ai:llama',
      action: 'syncLlamaModelsToRegistry',
    });
    return 0;
  }
}

/**
 * 各版本/变体期望 SHA256（已登记启用强校验；未登记时仅 warning 并记录实际值）
 * key: LLAMA_VERSION → variant；value: 期望 sha256（小写 hex）
 * 官方校验值来源：GitHub Release API digest（2026-08-02 发布，asset digest 逐项核对）
 */
export const EXPECTED_SHA256: Record<string, Record<string, string>> = {
  b10225: {
    'win-cpu-x64':
      '79ae579ed5083435baa0abaee4b3e18d0c5b2eafdb05c8c77afddf3c7977e553',
    'ubuntu-x64':
      '0ddec0d5868abd5c892725c872db76f3867891a88f33205e41452f5955c84085',
    'ubuntu-arm64':
      'e9eff82a9846e66a75127bad039cca5d97714dc6cd5be552ccc7aeb026f41d98',
    'macos-arm64':
      '22501218e24108aff81fddf298c1afecb017be52adfd0810d2c64da3519e3c69',
    'macos-x64':
      'd087717d40d30d8bcf88cd84a67189d3c8891a572fd87b22e7d0dfcafac84dd6',
  },
};

// ============================================================
// 模型迁移功能（Task 2.1）
// ============================================================

/** 迁移进度事件 */
export interface MigrateProgress {
  current: number;
  total: number;
  file: string;
  percent: number;
  phase: 'migrating' | 'skipped' | 'error';
  error?: string;
}

/** 迁移结果 */
export interface LlamaMigrateResponse {
  success: boolean;
  migratedFiles: Array<{
    source: string;
    destination: string;
    size: number;
  }>;
  skippedFiles: string[];
  failedFiles: Array<{
    path: string;
    error: string;
  }>;
  elapsedMs: number;
}

/**
 * 扫描目录下所有 .gguf 文件（递归，带深度限制）
 */
export async function scanGgufFiles(
  dir: string,
  depth: number = 0,
  maxDepth: number = 5
): Promise<string[]> {
  const fs = require('fs/promises');
  const results: string[] = [];

  logger.debug('开始扫描 GGUF 文件', { dir, depth, maxDepth });

  // 超过最大深度则停止递归
  if (depth > maxDepth) {
    logger.debug('达到最大递归深度，停止扫描', { dir, depth });
    return results;
  }

  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    logger.debug('读取目录条目', { dir, entryCount: entries.length });

    let ggufCount = 0;
    let dirCount = 0;

    for (const entry of entries) {
      const fullPath = join(dir, entry.name);

      if (entry.isDirectory()) {
        // 跳过符号链接目录（防止循环引用）
        if (entry.isSymbolicLink?.()) {
          logger.warn('跳过符号链接目录，防止无限递归', { path: fullPath });
          continue;
        }
        dirCount++;
        const subFiles = await scanGgufFiles(fullPath, depth + 1, maxDepth);
        results.push(...subFiles);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.gguf')) {
        results.push(fullPath);
        ggufCount++;
        logger.debug('找到 GGUF 文件', { path: fullPath, size: 'pending' });
      }
    }

    logger.debug('目录扫描完成', {
      dir,
      ggufFound: ggufCount,
      subDirs: dirCount,
      depth,
      totalResults: results.length,
    });
  } catch (err: any) {
    logger.warn('目录扫描失败', {
      dir,
      depth,
      error: err.code || err.message,
      reason:
        err.code === 'ENOENT'
          ? '目录不存在'
          : err.code === 'EACCES'
            ? '无权限'
            : '其他错误',
    });
    // 目录不存在或无权限，静默返回
  }

  return results;
}

/**
 * 模型迁移进度回调类型
 */
export type MigrateProgressCallback = (progress: MigrateProgress) => void;

/**
 * 扩展 LlamaCppServerManager 类，添加迁移方法
 */
declare module './LlamaCppServerManager.js' {
  interface LlamaCppServerManager {
    migrateModels(params: {
      targetDir: string;
      copy: boolean;
      overwrite: boolean;
      onProgress?: MigrateProgressCallback;
      signal?: AbortSignal;
    }): Promise<LlamaMigrateResponse>;
  }
}

// 在 LlamaCppServerManager 类原型上添加 migrateModels 方法
LlamaCppServerManager.prototype.migrateModels = async function (params: {
  targetDir: string;
  copy: boolean;
  overwrite: boolean;
  onProgress?: MigrateProgressCallback;
  signal?: AbortSignal;
}): Promise<LlamaMigrateResponse> {
  const startTime = Date.now();
  const config = this.getConfig();
  const sourceDir = config.modelsDir
    ? resolveLlamaModelsDir(config.modelsDir)
    : resolveLlamaModelsDir();
  const { targetDir, copy, overwrite, onProgress, signal } = params;

  const result: LlamaMigrateResponse = {
    success: true,
    migratedFiles: [],
    skippedFiles: [],
    failedFiles: [],
    elapsedMs: 0,
  };

  logger.info('开始迁移模型文件', {
    sourceDir,
    targetDir,
    mode: copy ? 'copy' : 'move',
    overwrite,
    autoStart: config.autoStart,
  });

  // 1. 获取源目录所有 .gguf 文件
  logger.info('扫描源目录中的 GGUF 文件', { sourceDir });
  const scanStart = Date.now();
  const sourceFiles = await scanGgufFiles(sourceDir, 0, 5);
  const scanDurationMs = Date.now() - scanStart;
  logger.info('扫描完成', {
    sourceDir,
    fileCount: sourceFiles.length,
    scanDurationMs,
  });

  if (sourceFiles.length === 0) {
    logger.info('源目录无 GGUF 文件，无需迁移', { sourceDir });
    result.elapsedMs = Date.now() - startTime;
    return result;
  }

  // 2. 统计源文件总大小
  let totalSizeBytes = 0;
  try {
    for (const f of sourceFiles) {
      totalSizeBytes += statSync(f).size;
    }
  } catch {}
  logger.info('待迁移文件统计', {
    fileCount: sourceFiles.length,
    totalSizeGB: (totalSizeBytes / 1024 ** 3).toFixed(2),
  });

  // 3. 逐文件迁移
  for (let i = 0; i < sourceFiles.length; i++) {
    // 检查是否取消
    if (signal?.aborted) {
      result.success = false;
      logger.info('迁移被用户取消', {
        processed: i,
        total: sourceFiles.length,
        migrated: result.migratedFiles.length,
        skipped: result.skippedFiles.length,
        failed: result.failedFiles.length,
      });
      break;
    }

    const sourcePath = sourceFiles[i];
    const fileName = basename(sourcePath);
    const destPath = join(targetDir, fileName);

    logger.debug('开始处理文件', {
      index: i + 1,
      total: sourceFiles.length,
      fileName,
      sourcePath,
      destPath,
    });

    try {
      // 检查目标是否已存在
      const destExists = existsSync(destPath);

      if (destExists && !overwrite) {
        const existingSize = statSync(destPath).size;
        result.skippedFiles.push(sourcePath);
        logger.debug('文件已存在且不覆盖，跳过', {
          fileName,
          destPath,
          existingSizeGB: (existingSize / 1024 ** 3).toFixed(2),
        });
        onProgress?.({
          current: i + 1,
          total: sourceFiles.length,
          file: fileName,
          percent: Math.round(((i + 1) / sourceFiles.length) * 100),
          phase: 'skipped',
        });
        continue;
      }

      // 获取源文件大小
      const stat = statSync(sourcePath);
      const fileSizeGB = stat.size / 1024 ** 3;

      // 迁移文件
      if (copy) {
        // 复制模式
        logger.debug('复制文件中', { fileName, sizeGB: fileSizeGB.toFixed(2) });
        const fsPromises = require('fs/promises');
        await fsPromises.copyFile(sourcePath, destPath);
      } else {
        // 移动模式（跨磁盘时自动降级）
        try {
          logger.debug('移动文件中', {
            fileName,
            sizeGB: fileSizeGB.toFixed(2),
          });
          renameSync(sourcePath, destPath);
        } catch (err: any) {
          if (err.code === 'EXDEV' || err.code === 'XDEV') {
            // 跨盘符降级：复制 + 删除源
            logger.info('跨磁盘移动已降级为复制+删除', {
              fileName,
              sourcePath,
              destPath,
              errorCode: err.code,
            });
            const fsPromises = require('fs/promises');
            await fsPromises.copyFile(sourcePath, destPath);
            unlinkSync(sourcePath);
            logger.debug('降级迁移完成', { fileName });
          } else {
            logger.error('移动文件失败', {
              fileName,
              sourcePath,
              destPath,
              errorCode: err.code,
              errorMessage: err.message,
            });
            throw err;
          }
        }
      }

      // 验证文件
      const destStat = statSync(destPath);
      result.migratedFiles.push({
        source: sourcePath,
        destination: destPath,
        size: stat.size,
      });

      logger.info('文件迁移成功', {
        fileName,
        sizeGB: fileSizeGB.toFixed(2),
        mode: copy ? 'copy' : 'move',
      });

      // 推送进度
      onProgress?.({
        current: i + 1,
        total: sourceFiles.length,
        file: fileName,
        percent: Math.round(((i + 1) / sourceFiles.length) * 100),
        phase: 'migrating',
      });
    } catch (fileError: any) {
      result.failedFiles.push({
        path: sourcePath,
        error:
          fileError instanceof Error ? fileError.message : String(fileError),
      });
      result.success = false;

      logger.error('文件迁移失败', {
        fileName,
        sourcePath,
        errorCode: fileError.code,
        errorMessage: fileError.message || String(fileError),
        stack: fileError.stack?.slice(0, 200),
      });

      onProgress?.({
        current: i + 1,
        total: sourceFiles.length,
        file: fileName,
        percent: Math.round(((i + 1) / sourceFiles.length) * 100),
        phase: 'error',
        error:
          fileError instanceof Error ? fileError.message : String(fileError),
      });
    }
  }

  result.elapsedMs = Date.now() - startTime;

  logger.info('模型迁移完成', {
    success: result.success,
    sourceDir,
    targetDir,
    migrated: result.migratedFiles.length,
    migratedSizeGB: (
      result.migratedFiles.reduce((s, f) => s + f.size, 0) /
      1024 ** 3
    ).toFixed(2),
    skipped: result.skippedFiles.length,
    failed: result.failedFiles.length,
    elapsedMs: result.elapsedMs,
    failedDetails: result.failedFiles.map((f) => ({
      path: f.path,
      error: f.error.slice(0, 100),
    })),
  });

  return result;
};

/** 全局单例 */
export const llamaCppServerManager = LlamaCppServerManager.getInstance();
