/**
 * LlamaCppServerManager 顶层配置/下载辅助（P3-3 #1824/#1826 自 LlamaCppServerManager.ts 抽出）
 */
import { exec as nodeExec, execFile, type ChildProcess } from 'child_process';
import { promisify } from 'util';
import { createHash } from 'crypto';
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
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
import { LOCAL_HTTP_HOST } from '@openliri/kernel';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('ai:llama');

export const execAsync = promisify(nodeExec);

/** 锁定 llama.cpp Release 版本（不追 latest，升级需显式更新；格式 b<5位数字>） */
export const LLAMA_VERSION = 'b10225';

/** 服务器状态 */
export type LlamaServerStatus =
  | 'stopped'
  | 'downloading'
  | 'starting'
  | 'running'
  | 'error';

/** Llama 服务端状态转移规则表（唯一转移事实源，2027-01-02 迁移） */
export const LLAMA_SERVER_TRANSITIONS: Record<
  LlamaServerStatus,
  LlamaServerStatus[]
> = {
  stopped: ['downloading', 'starting', 'error'],
  downloading: ['starting', 'running', 'error', 'stopped'],
  starting: ['running', 'error', 'stopped'],
  running: ['stopped', 'error'],
  error: ['stopped', 'downloading', 'starting', 'error'],
};

/** KV cache 量化档位（D1: low=q4_0 / medium=q8_0 / high=f16） */
export type LlamaKvCacheTier = 'low' | 'medium' | 'high';

/** Flash Attention 三态（D2 显式传默认值 auto） */
export type LlamaFlashAttn = 'off' | 'on' | 'auto';

/** llama-server 运行配置（设计定稿 2026-08-10，见 spec §2.5） */
export interface LlamaServerConfig {
  host: string;
  port: number;
  /** GGUF 模型文件绝对路径（为空则不启动服务） */
  model: string;
  /** 是否随应用自动启动 */
  autoStart: boolean;
  /** GPU 层数（0 = 纯 CPU） */
  gpuLayers: number;
  /** 上下文窗口 */
  contextWindow: number;
  /** KV cache 量化档位（--cache-type-k/v） */
  kvCache: LlamaKvCacheTier;
  /**
   * 空闲休眠秒数（--sleep-idle-seconds；0 = 不启用）。
   *
   * 2026-12-25：真机 8.4GB GGUF 的 llama-server 常驻 RSS ≈ 15GB；开启后
   * 空闲超时自动进入 sleeping 并释放模型内存（实测 15GB → ~21MB），
   * 收到新请求自动唤醒并按需重载模型。
   */
  idleSleepSeconds: number;
  /** 计算线程（--threads；0 = 不传，llama-server 自动，D3） */
  threads: number;
  /** 批大小（--batch-size；0 = 不传，llama-server 默认 2048，D3） */
  batchSize: number;
  /** 采样温度（--temp；D2 显式传默认值 0.8） */
  temperature: number;
  /** --top-k（D2 默认 40） */
  topK: number;
  /** --top-p（D2 默认 0.95） */
  topP: number;
  /** --repeat-penalty（D2 默认 1.1） */
  repeatPenalty: number;
  /** --seed（D2 默认 -1 = 随机） */
  seed: number;
  /** --no-mmap */
  noMmap: boolean;
  /** --mlock */
  mlock: boolean;
  /** --flash-attn [on/off/auto] */
  flashAttn: LlamaFlashAttn;
  /** 用户自定义 GGUF 模型存放目录（为空则使用默认路径） */
  modelsDir?: string;
}

export const DEFAULT_CONFIG: LlamaServerConfig = {
  host: LOCAL_HTTP_HOST,
  port: 11435,
  model: '',
  autoStart: true,
  gpuLayers: 0,
  contextWindow: 4096,
  kvCache: 'high',
  idleSleepSeconds: 300,
  threads: 0,
  batchSize: 0,
  temperature: 0.8,
  topK: 40,
  topP: 0.95,
  repeatPenalty: 1.1,
  seed: -1,
  noMmap: false,
  mlock: false,
  flashAttn: 'auto',
  modelsDir: '', // 空字符串表示使用默认路径
};

/** KV cache 档位 → --cache-type-k/v 值（D1） */
export const KV_CACHE_TYPE: Record<LlamaKvCacheTier, string> = {
  low: 'q4_0',
  medium: 'q8_0',
  high: 'f16',
};

/**
 * 组装 llama-server 启动参数（D4：抽为纯函数便于单测）。
 * 规则：核心参数始终传入；threads/batchSize = 0 时不传（D3 自动语义）；
 * 采样与高级参数显式传默认值（D2）；noMmap/mlock 仅开启时传。
 */
export function buildArgs(config: LlamaServerConfig): string[] {
  const args = [
    '--host',
    config.host,
    '--port',
    String(config.port),
    '--model',
    config.model,
    '--n-gpu-layers',
    String(config.gpuLayers),
    '--ctx-size',
    String(config.contextWindow),
  ];

  const kvType = KV_CACHE_TYPE[config.kvCache];
  args.push('--cache-type-k', kvType, '--cache-type-v', kvType);

  if (config.threads > 0) args.push('--threads', String(config.threads));
  if (config.batchSize > 0) {
    args.push('--batch-size', String(config.batchSize));
  }
  if (config.idleSleepSeconds > 0) {
    args.push('--sleep-idle-seconds', String(config.idleSleepSeconds));
  }

  args.push(
    '--temp',
    String(config.temperature),
    '--top-k',
    String(config.topK),
    '--top-p',
    String(config.topP),
    '--repeat-penalty',
    String(config.repeatPenalty),
    '--seed',
    String(config.seed)
  );

  if (config.noMmap) args.push('--no-mmap');
  if (config.mlock) args.push('--mlock');
  args.push('--flash-attn', config.flashAttn);

  return args;
}

/** 崩溃退避重启：基础延迟 1s，指数增长，上限 30s */
export {
  LLAMA_RESTART_BASE_MS as RESTART_BASE_MS,
  LLAMA_RESTART_MAX_MS as RESTART_MAX_MS,
} from '@openliri/infra/constants';

/**
 * 估算模型文件加载后可用的安全上下文窗口。
 * 基于：模型文件大小 + KV cache 预估 ≤ 物理内存 × 安全系数(0.65)
 *
 * KV cache 估算公式（llama.cpp 默认 f16 KV）：
 *   kv_cache_bytes ≈ context_tokens × 2 × n_layers × hidden_size × 2 bytes
 *   简化为：context_tokens ≈ (free_ram_gb * 1024^3 * 0.35) / (2 * 2048 * 2)
 *   即：留给 KV cache 的内存 ≈ 剩余内存 × 0.35
 *       每个 token 每层 ≈ 4096 bytes (hidden_size=2048 × 2bytes × 2)
 *
 * 实际场景中 128K context 对 CPU 推理完全没必要，
 * 推荐值根据模型大小分级，既保证对话流畅又不浪费内存。
 */
export function resolveSafeContextWindow(
  modelPath: string,
  currentWindow: number
): { recommended: number; reason: string; autoAdjusted: boolean } {
  // 模型大小检测
  let modelSizeGB = 0;
  try {
    const stat = statSync(modelPath);
    modelSizeGB = stat.size / (1024 * 1024 * 1024);
  } catch {
    // f2-1 (H 类补充 #1) 修复 / CS05 配置尊重性：
    // statSync(modelPath) 失败 ≠ "用户的 contextWindow 必须被强制覆盖为 4096"。
    // 旧实现无条件兜底 4096+autoAdjusted=true → 即使用户显式配置了合法值 8192
    // 也被静默改写，影响语义且使测试（路径不存在的断言）永远命中兜底。
    // 新策略：
    //   currentWindow 是正整数且 ≤ 8192（保守上限 8K，符合 8GB 内存安全承载）
    //     → 尊重用户显式输入，不 auto-adjust。
    //   currentWindow 缺失/NaN/≤0/非整数/超 32K（硬上限）或 > 8192 且未知模型/RAM 约束
    //     → 兜底 4096。
    if (
      Number.isFinite(currentWindow) &&
      Number.isInteger(currentWindow) &&
      currentWindow > 0 &&
      currentWindow <= 8192
    ) {
      return {
        recommended: currentWindow,
        reason:
          '模型文件不可访问，但 contextWindow 为合法显式配置（≤8192），尊重用户输入不自动调整',
        autoAdjusted: false,
      };
    }
    const sanitized =
      Number.isFinite(currentWindow) && currentWindow > 0 ? currentWindow : 0;
    logger.warn(
      '模型文件不可访问且配置缺失/超限，使用保守默认 contextWindow=4096（尊重合法配置原则）',
      {
        rawCurrentWindow: sanitized > 0 ? sanitized : '(缺失/非法)',
        fallback: 4096,
        modelPath,
      }
    );
    return {
      recommended: 4096,
      reason: '模型文件不可访问且配置缺失/超限，使用安全默认值 4096',
      autoAdjusted: true,
    };
  }

  // 物理内存检测
  let totalRAMGB = 0;
  let freeRAMGB = 0;
  try {
    if (process.platform === 'win32') {
      const os = require('os') as {
        totalmem: () => number;
        freemem: () => number;
      };
      totalRAMGB = os.totalmem() / (1024 * 1024 * 1024);
      freeRAMGB = os.freemem() / (1024 * 1024 * 1024);
    } else {
      const os = require('os') as {
        totalmem: () => number;
        freemem: () => number;
      };
      totalRAMGB = os.totalmem() / (1024 * 1024 * 1024);
      freeRAMGB = os.freemem() / (1024 * 1024 * 1024);
    }
  } catch {
    freeRAMGB = 4; // 保守假设
    totalRAMGB = 8;
  }

  // 留给模型 + KV cache 的内存上限（物理内存的 65%）
  const budgetGB = totalRAMGB * 0.65;
  const remainingForKvGB = Math.max(0, budgetGB - modelSizeGB);

  // KV cache 估算：每个 token ≈ 4096 bytes (hidden_size=2048, f16)
  // 实际 hidden_size 因模型而异，但 4096 bytes/token 是保守估算
  const ESTIMATED_BYTES_PER_TOKEN = 4096;
  const maxKvTokensByRAM = Math.floor(
    (remainingForKvGB * 1024 * 1024 * 1024) / ESTIMATED_BYTES_PER_TOKEN
  );

  // 根据模型大小推荐 context window（分级）
  // 小模型 (<3B): 8K~16K
  // 中模型 (3B-13B): 4K~8K
  // 大模型 (>13B): 4K
  let modelBasedRecommendation: number;
  if (modelSizeGB < 2) {
    modelBasedRecommendation = 16384; // 小模型允许较大 context
  } else if (modelSizeGB < 8) {
    modelBasedRecommendation = 8192; // 中模型
  } else {
    modelBasedRecommendation = 4096; // 大模型保守推荐
  }

  // 取两者中较小值：RAM 限制 vs 模型推荐
  const ramLimited = Math.min(maxKvTokensByRAM, 32768); // 硬上限 32K
  const recommended = Math.max(
    2048,
    Math.min(modelBasedRecommendation, ramLimited)
  );

  // 判断当前值是否合理
  const warnings: string[] = [];
  if (currentWindow > 32768) {
    warnings.push(`当前值 ${currentWindow} 远超 32K，对 CPU 推理极不友好`);
  }
  if (currentWindow > maxKvTokensByRAM && maxKvTokensByRAM > 0) {
    warnings.push(
      `当前值 ${currentWindow} 可能超出剩余内存(${remainingForKvGB.toFixed(1)}GB) 能承载的 KV cache 上限(${maxKvTokensByRAM} tokens)`
    );
  }
  if (currentWindow > modelBasedRecommendation * 2) {
    warnings.push(
      `当前值 ${currentWindow} 远超模型 ${modelSizeGB.toFixed(1)}GB 的推荐值(${modelBasedRecommendation})，可能导致加载慢/推理卡`
    );
  }

  if (warnings.length === 0) {
    return {
      recommended: currentWindow,
      reason: `当前值合理（模型 ${modelSizeGB.toFixed(1)}GB, 内存 ${freeRAMGB.toFixed(1)}GB/${totalRAMGB.toFixed(1)}GB）`,
      autoAdjusted: false,
    };
  }

  return {
    recommended,
    reason: warnings.join('；'),
    autoAdjusted: true,
  };
}

/**
 * 默认配置源：从 config.json 的 llama 段读取。
 * 使用 require 按需加载 @openliri/infra/config，避免 barrel 循环依赖（paths.ts 同款约束）。
 */
export function defaultConfigProvider(): Partial<LlamaServerConfig> {
  try {
    const { getConfigValue } = require('@openliri/infra/config') as {
      getConfigValue: <T>(key: string) => T | undefined;
    };
    const cfg = getConfigValue<Partial<LlamaServerConfig>>('llama');
    return cfg && typeof cfg === 'object' ? cfg : {};
  } catch {
    return {};
  }
}

/**
 * 平台 → 官方预编译变体名（llama.cpp Release 命名规则 llama-<v>-bin-<variant>.<ext>）
 * Phase 1 仅覆盖 CPU 变体；CUDA/Metal GPU 变体由专业配置页面（Phase 3）扩展
 * 变体名必须与官方资产一致：Linux 资产名为 ubuntu-*（非 linux-*），
 * 未知平台直接抛错（曾错误 fallback 到 `linux-${arch}`，导致 win-arm64 下载 linux 包）
 */
export function resolveDownloadVariant(): string {
  const { platform, arch } = process;
  if (platform === 'win32' && arch === 'x64') return 'win-cpu-x64';
  if (platform === 'linux' && arch === 'x64') return 'ubuntu-x64';
  if (platform === 'linux' && arch === 'arm64') return 'ubuntu-arm64';
  if (platform === 'darwin' && arch === 'arm64') return 'macos-arm64';
  if (platform === 'darwin' && arch === 'x64') return 'macos-x64';
  throw new AppError(
    `当前平台不受支持（llama.cpp 官方无预编译包: ${platform}-${arch}）`,
    ErrorCategory.EXECUTION,
    ErrorSeverity.HIGH,
    'LLAMA_PLATFORM_UNSUPPORTED'
  );
}

/** 下载 URL（可注入便于测试）；Windows 资产为 .zip，Linux/macOS 资产为 .tar.gz */
export function resolveDownloadUrl(version = LLAMA_VERSION): string {
  const variant = resolveDownloadVariant();
  const ext = variant.startsWith('win-') ? 'zip' : 'tar.gz';
  return `https://github.com/ggml-org/llama.cpp/releases/download/${version}/llama-${version}-bin-${variant}.${ext}`;
}

/**
 * 校验下载内容 SHA256（清单登记时强校验并抛错；未登记时记录实际值并返回）
 * @returns 实际 sha256
 */
export function verifySha256(
  data: Buffer,
  expectedSha256: string | undefined,
  version: string
): string {
  const actual = createHash('sha256').update(data).digest('hex');
  if (expectedSha256) {
    if (actual !== expectedSha256) {
      throw new Error(
        `SHA256 校验失败: 期望 ${expectedSha256}, 实际 ${actual}`
      );
    }
    logger.debug('SHA256 校验通过');
  } else {
    logger.warning(
      `版本 ${version} 未登记 SHA256（请登记后启用强校验），实际=${actual}`
    );
  }
  return actual;
}

/** 状态信息（GET /v1/llama/status 返回体） */
export interface LlamaServerStatusInfo {
  status: LlamaServerStatus;
  version: string;
  binaryExists: boolean;
  binaryPath: string;
  running: boolean;
  host: string;
  port: number;
  model: string;
  modelsDir: string;
  models: string[];
  lastError: string | null;
  restartCount: number;
}

/** 健康探测结果（便于测试断言） */
export interface HealthProbe {
  reachable: boolean;
  port: number;
}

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

export const LLAMACPP_PROVIDER_TYPE = 'llamacpp' as const;
