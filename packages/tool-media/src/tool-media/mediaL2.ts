// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 媒体 L2（本地 Python worker / 媒体侧车）分析端口（2026-12-25 从 ImageAnalysisTool 拆出）。
 *
 * 拆分目的：让 `ImageAnalysisTool` / `PdfExtractTool` / `DocInspectTool` 等只依赖
 * **共享 L2 能力模块**，而不是互相 import 工具类（视觉能力域解耦约束 R49）。
 * `ImageAnalysisTool` 继续 re-export 本模块的公开符号以保持既有导入路径兼容。
 */

import { WorkerGuard } from '@openliri/tool-runtime/python/WorkerGuard';
import { isMediaSidecarEnabled } from '@openliri/tool-runtime/sidecar/mediaSidecarLifecycle';
import {
  createL2WorkerJobPort,
  createL2WorkerPort,
  isMediaSidecarJobEnabled,
  type L2WorkerJobPort,
  type L2WorkerPort,
} from '@openliri/tool-runtime/sidecar/SidecarMediaAnalyzer';

/**
 * OCR 结果
 */
export interface OcrResult {
  text: string;
  confidence: number;
  blocks: Array<{
    text: string;
    confidence: number;
    bbox: number[][];
  }>;
  language: string;
}

/** L2 分析 WorkerGuard（懒加载单例） */
let l2WorkerGuard: WorkerGuard | null = null;

/** 媒体侧车 L2 分析端口（`TOOL_SIDECAR_MEDIA` 开时使用；懒加载单例） */
let l2SidecarWorker: L2WorkerPort | null = null;

/** 媒体侧车 L2 **作业模式**端口（`TOOL_SIDECAR_MEDIA && TOOL_JOB_SUSPEND` 双开时使用；懒加载单例） */
let l2SidecarJobWorker: L2WorkerJobPort | null = null;

/**
 * L2 模型调用的**默认超时**（2026-12-13 真机实证）。
 *
 * 30s 对**首次调用**不够：easyocr 首跑要下载并加载检测/识别模型 —— 真机日志里
 * worker 刚打印 `Downloading detection model, please wait…`，请求就被 30s 超时打断，
 * 上层只能判 `env_unavailable`（把「模型还没下载完」误报成「本机不可用」）。
 * knowledge 侧扫描件 OCR 早已用 5min（`PdfOcrExtractor.OCR_REQUEST_TIMEOUT_MS`），这里同源。
 *
 * 正常调用仍是毫秒级返回；这段预算只对「首跑加载 / 大图推理」有意义。
 */
export const L2_DEFAULT_TIMEOUT_MS = 300_000;

/**
 * L2 分析**单一收口**（T1-2② C₂，2026-10-13）：
 *  - `TOOL_SIDECAR_MEDIA && TOOL_JOB_SUSPEND` **双开** ⇒ **作业模式**（提交 → 挂起 → 完成 → 续跑）；
 *  - 否则 ⇒ **既有路径**（`WorkerGuard` / 同步侧车端口），与本改动前**逐字等价**（零行为变更）。
 *
 * @param timeoutMs 同步路径的请求超时（作业模式自带挂起等待，不用超时）；缺省 {@link L2_DEFAULT_TIMEOUT_MS}
 * @returns `null` = L2 不可用（内置 Python worker 熔断）⇒ 调用方按**既有语义**降级 L3；
 *          侧车（同步 / 作业）不可用或未覆盖 ⇒ **抛错**（fail-closed，**不**回落 `WorkerGuard`）。
 */
export async function l2Analyze<T>(
  method: string,
  params: Record<string, unknown>,
  sessionId: string | undefined,
  timeoutMs: number = L2_DEFAULT_TIMEOUT_MS
): Promise<T | null> {
  if (isMediaSidecarJobEnabled()) {
    // 作业模式**必须**能定位会话（否则无法登记作业挂起）⇒ 缺失时 **fail-closed 抛错**
    // （**不**静默退回同步路径：那会造成"同一工具两条隐性轨道"，正是 spec §2 反目标）
    if (!sessionId) {
      throw new Error(
        '媒体侧车作业模式需要 sessionId（当前 ToolUseContext 未提供）⇒ 无法登记作业挂起'
      );
    }
    l2SidecarJobWorker ??= createL2WorkerJobPort();
    return l2SidecarJobWorker.requestJobResult<T>(method, params, {
      sessionId,
    });
  }
  const guard = getL2WorkerGuard();
  if (!guard) return null;
  return guard.requestResult<T>(method, params, timeoutMs);
}

/**
 * Python worker 的**环境层**失败码（2026-11-28，真机 `session_mwz477wj251057474e`）。
 *
 * 现场：`analyze.l2.ocr` 因本机没装 `easyocr` 抛错（worker 侧 `code=MODEL_NOT_INSTALLED`），
 * 降级 L3 也失败后按通用失败返回 ⇒ 计入 `consecutiveInvalidTurns`（模型没错，是本机缺依赖）。
 * 这里只认**结构化 code**（CS02：不解析错误文案），由 `WorkerGuard.PythonWorkerRpcError` 携带。
 */
const ENV_RPC_FAILURE_CODES: ReadonlySet<string> = new Set([
  'MODEL_NOT_INSTALLED',
  // worker 进程不可用 / 未就绪（同属环境事实；本次未观测到，纳入以防同类误判）
  'PYTHON_UNAVAILABLE',
  'WORKER_NOT_READY',
]);

/** 从（鸭子类型的）RPC 错误取 env 失败分型；非环境类 ⇒ `undefined`（导出供同类工具/单测复用） */
export function envFailureKindOf(
  error: unknown
): 'env_unavailable' | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && ENV_RPC_FAILURE_CODES.has(code)
    ? 'env_unavailable'
    : undefined;
}

/**
 * 本机 L2 媒体识别通道是否**可达**（2026-12-13，供 `doc_inspect` 的 `engines.localOcr`）。
 *
 * 语义边界（如实）：返回 `true` 只说明「worker 通道存在」，**不代表** easyocr 已安装 ——
 * 是否真的能识别只有发起请求时才知道，失败会由调用方按 `env_unavailable` 如实归因。
 * 不发起推理、不阻塞（`WorkerGuard` 构造是懒加载，python 进程在首次请求时才拉起）。
 */
export function isLocalOcrAvailable(): boolean {
  if (isMediaSidecarEnabled() || isMediaSidecarJobEnabled()) return true;
  return getL2WorkerGuard() !== null;
}

/**
 * 获取 L2 分析端口
 *
 * · `TOOL_SIDECAR_MEDIA` 关（默认）⇒ 既有 `WorkerGuard` 路径（与本改动前**逐字等价**，零行为变更）；
 * · 开 ⇒ 经**受管媒体侧车**（`media.analyze`）；侧车不可用/未覆盖 ⇒ fail-closed 抛错（不回落 WorkerGuard）。
 *
 * Python 进程不可用时返回 null，调用方应降级到 L3（开关关路径维持既有语义）。
 */
function getL2WorkerGuard(): L2WorkerPort | null {
  if (isMediaSidecarEnabled()) {
    l2SidecarWorker ??= createL2WorkerPort();
    return l2SidecarWorker;
  }
  if (l2WorkerGuard?.isCircuitOpen()) {
    return null;
  }
  if (!l2WorkerGuard) {
    l2WorkerGuard = new WorkerGuard({
      maxRestarts: 5,
      restartDelayBaseMs: 1000,
      circuitBreaker: true,
      healthCheckIntervalMs: 30000,
    });
  }
  return l2WorkerGuard;
}
