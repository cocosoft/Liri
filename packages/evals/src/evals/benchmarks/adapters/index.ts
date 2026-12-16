// MIT License
// Copyright (c) 2026 190615273@qq.com

/** 外部基准适配器出口（2026-12-16） */

export { BFCL_ADAPTER_ID, bfclAdapter, checkBfclAnswer } from './bfcl.js';
export type { BfclFunctionDef, BfclRecord } from './bfcl.js';
export { GAIA_ADAPTER_ID, gaiaAdapter, scoreGaiaAnswer } from './gaia.js';
export type { GaiaRecord } from './gaia.js';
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
