/**
 * LlamaCppServerManager 配置/日志基类（P3-3 #1824/#1826 自 LlamaCppServerManager.ts 抽出）
 */
import { exec as nodeExec, execFile, type ChildProcess } from 'child_process';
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
import { getRuntimeConfig } from '@openliri/infra/config';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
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

export abstract class LlamaCppConfigBase {
  protected config: LlamaServerConfig = { ...DEFAULT_CONFIG };
  protected status: LlamaServerStatus = 'stopped';
  protected serverProcess: ChildProcess | null = null;
  protected lastError: string | null = null;
  protected restartCount = 0;
  protected shouldRun = false;
  protected stopping = false;
  protected restartTimer: ReturnType<typeof setTimeout> | null = null;
  protected readonly configProvider: () => Partial<LlamaServerConfig>;
  /**
   * 日志存储门面（大文件拆分 spec §35）：文件路径 / 订阅 / 追加与 fs.watch + 轮询兜底
   * 已外迁 `./LlamaServerLogs.ts`。
   */
  protected readonly logs = new LlamaServerLogs();
  /** spawn 子进程 stderr 尾部（失败诊断） */
  protected lastStderr = '';
  /** 最近一次健康探测时间（getStatus 节流） */
  protected lastHealthProbeAt = 0;
  /** 上次扫描到的 GGUF 列表（模型变更检测） */
  protected lastScannedModels: string[] | null = null;
  /** 模型注册同步进行中（防重入） */
  protected modelSyncInFlight = false;
  /**
   * 配置级失败标记（模型文件不存在 / 路径不可访问等静态错误）。
   * 一旦置位，onProcessExit 不再触发退避重启（CS03：本地配置错误不是概率可观的外部故障，
   * 反复 spawn + exit code=1 只会产生垃圾日志并重置 K-3 中的 provider 反注册计数器）。
   * 清除条件：用户在 UI 改了 model/modelsDir 并重启 → start() 入口重新评估。
   */
  protected _configFailed = false;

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
    const envPort = Number(getRuntimeConfig<string>('ai.llamaCpp.port'));
    const envModel = getRuntimeConfig<string>('ai.llamaCpp.model');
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

  protected sameModelList(a: string[], b: string[]): boolean {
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
}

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
