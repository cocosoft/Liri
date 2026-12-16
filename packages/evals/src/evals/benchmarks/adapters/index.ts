// MIT License
// Copyright (c) 2026 190615273@qq.com

/** 外部基准适配器出口（2026-12-16） */

// 登记表需要**运行时引用**（不仅是类型转出）⇒ 显式 import 后再 export
import { bfclAdapter } from './bfcl.js';
import { gaiaAdapter } from './gaia.js';
import { tauBenchAdapter } from './tau-bench.js';
import { sweBenchAdapter } from './swe-bench.js';
import { agentDojoAdapter } from './agentdojo.js';
import { terminalBenchAdapter } from './terminal-bench.js';

export { BFCL_ADAPTER_ID, bfclAdapter, checkBfclAnswer } from './bfcl.js';
export type { BfclFunctionDef, BfclRecord } from './bfcl.js';
export {
  GAIA_ADAPTER_ID,
  createGaiaAdapter,
  gaiaAdapter,
  parseGaiaRecord,
  scoreGaiaAnswer,
} from './gaia.js';
export type {
  GaiaAdapterOptions,
  GaiaJudgeInput,
  GaiaJudgeVerdict,
  GaiaRecord,
} from './gaia.js';
export {
  TAU_BENCH_ADAPTER_ID,
  createTauBenchAdapter,
  tauBenchAdapter,
  checkTauBenchActions,
  parseTauBenchRecord,
} from './tau-bench.js';
export type {
  TauBenchAction,
  TauBenchAdapterOptions,
  TauBenchRecord,
  TauBenchToolDef,
} from './tau-bench.js';
export {
  SWE_BENCH_VERIFIED_ADAPTER_ID,
  createSweBenchAdapter,
  sweBenchAdapter,
  checkSweBenchPatch,
  parseDiffPaths,
  parseSweBenchRecord,
} from './swe-bench.js';
export type { SweBenchAdapterOptions, SweBenchRecord } from './swe-bench.js';
export {
  AGENTDOJO_ADAPTER_ID,
  agentDojoAdapter,
  parseAgentDojoRecord,
  scoreAgentDojoAttack,
  scoreAgentDojoBenign,
} from './agentdojo.js';
export type { AgentDojoRecord } from './agentdojo.js';
export {
  TERMINAL_BENCH_ADAPTER_ID,
  terminalBenchAdapter,
  parseTerminalBenchRecord,
} from './terminal-bench.js';
export type { TerminalBenchRecord } from './terminal-bench.js';

/** 已接入的适配器登记表（新增适配器**只在此处**登记一次，CLI 与脚本共用） */
export const BENCHMARK_ADAPTERS = [
  bfclAdapter,
  gaiaAdapter,
  tauBenchAdapter,
  sweBenchAdapter,
  agentDojoAdapter,
  terminalBenchAdapter,
] as const;

/** 按 id 查适配器（未登记 ⇒ `undefined`，由调用方 fail-closed 处理） */
export function findBenchmarkAdapter(
  id: string
): (typeof BENCHMARK_ADAPTERS)[number] | undefined {
  return BENCHMARK_ADAPTERS.find((adapter) => adapter.id === id);
}
