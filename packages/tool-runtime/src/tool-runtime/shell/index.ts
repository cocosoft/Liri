export type {
  ShellCapability,
  ShellExecutionResult,
  ShellFailureKind,
  ShellKind,
  ShellPolicyDecision,
  ShellRequest,
} from './shellContract';
export {
  getShellCapability,
  isShellKind,
  listShellCapabilities,
  shellDisplayName,
} from './shellCapabilities';
export {
  buildShellHint,
  buildWrongShellHint,
  findPosixOnCmdToken,
  findPowerShellCmdletToken,
  POSIX_ON_CMD_EQUIVALENTS,
  shellFailureKindForCode,
  type ShellHintInput,
} from './shellHints';
export {
  getShellSystemGuide,
  getShellToolDescription,
  SHELL_TOOL_DESCRIPTIONS,
  type ShellLocale,
  type ShellToolName,
} from './shellGuide';
export { evaluateShellPolicy, isBaseCommandAllowed } from './shellPolicy';
export {
  decodeShellBuffer,
  decodeShellOutput,
  normalizeShellFailureKind,
  runShellProcess,
  truncateShellOutput,
  type NormalizeShellFailureInput,
  type TruncatedShellOutput,
} from './shellExecutor';
export {
  getShellDiagnostics,
  recordShellDiagnostic,
  recordShellExecution,
  resetShellDiagnostics,
  resetShellDiagnosticsForTest,
  toShellFailureKind,
  type ShellDiagnosticEvent,
  type ShellDiagnosticsSnapshot,
} from './shellDiagnostics';
export {
  buildWindowsShellSandboxEnv,
  classifyWindowsSandboxFailure,
  resolveWindowsShellTempEnv,
  type WindowsSandboxFailureClassification,
} from './windowsShellSandbox';
export {
  buildWrongShellRoutingDecision,
  buildWrongShellRoutingResult,
  isWrongShellRoutingEnabled,
  WRONG_SHELL_ROUTING_ENV_FLAG,
} from './shellRouting';
