/** Liri 嵌入 DSH 运行时兼容层（P1：运行时校验 / profile 与 bundle 管理 / 子进程监督）。 */

export {
  DshBridgeClient,
  type DshBridgeClientOptions,
  type DshBridgeCommandDescriptor,
  type DshBridgeCommandResult,
  type DshBridgePromptContext,
  type DshBridgePromptSection,
  type DshBridgePromptSnapshot,
  type DshBridgeSkillDefinition,
  type DshBridgeSkillSummary,
  type DshBridgeSnapshot,
  type DshBridgeToolCallResult,
  type DshBridgeToolDescriptor,
  type DshBridgeToolError,
} from './bridgeClient';
export {
  DEFAULT_DSH_TOOL_PREFIX,
  createLiriDshTool,
  createLiriDshTools,
  mapDshToolDescriptor,
  toLiriDshToolName,
  toLiriToolResult,
  type DshLiriToolCallContext,
  type DshLiriToolDescriptor,
  type DshLiriToolOptions,
  type DshLiriToolResult,
  type DshLiriToolRiskClass,
} from './dshToolAdapter';
export {
  loadDshSkills,
  type DshLiriSkill,
  type LoadDshSkillsResult,
} from './dshSkillAdapter';
export {
  exchangeDshWebToken,
  fetchDshWebPage,
  type DshWebAuthResult,
} from './dshWebAuth';
export {
  DshWebProxy,
  type DshWebProxyAddress,
  type DshWebProxyOptions,
} from './dshWebProxy';
export {
  DSH_BRIDGE_PACKAGE_NAME,
  DshBridgeSession,
  ensureBridgeBundle,
  resolveBundledBridgeDir,
  type DshBridgeSessionOptions,
  type EnsureBridgeBundleOptions,
} from './bridgeSession';
export {
  DSH_COMPAT_DSH_VERSION,
  DSH_COMPAT_NODE_ENGINE_RANGE,
  DSH_COMPAT_NODE_VERSION,
  DSH_DEFAULT_PROFILE_NAME,
  DSH_PROFILE_NAME_PATTERN,
  DSH_PROFILE_TEMPLATE,
  DSH_RESERVED_PROFILE_NAMES,
} from './constants';
export {
  createDshEnv,
  runDshCli,
  type DshCliOptions,
  type DshCliResult,
} from './dshCli';
export { DshCompatError, type DshCompatErrorCode } from './errors';
export { isProcessAlive, terminateProcessTree } from './processControl';
export {
  defaultProcessRunner,
  type ProcessRunRequest,
  type ProcessRunResult,
  type ProcessRunner,
} from './processRunner';
export {
  addBundle,
  ensureProfile,
  readProfileManifest,
  removeBundle,
  setBundleSelected,
  type DshBundleCommandResult,
  type DshProfileManifest,
} from './profileManager';
export {
  resolveDshRuntimePaths,
  validateProfileName,
  type DshRuntimePaths,
} from './runtimePaths';
export {
  inspectRuntime,
  type RuntimeInspection,
  type RuntimeInspectionOptions,
} from './runtimeInspector';
export {
  DSH_COMPAT_TESTED_VERSIONS,
  checkCompatibilityMatrix,
  getVerifiedDshVersions,
  type CompatibilityCheckResult,
  type DshCompatMatrixEntry,
} from './compatibility';
export {
  resolveExtraPatchPaths,
  type ResolveExtraPatchPathsOptions,
} from './extraPatches';
export {
  DEFAULT_DSH_COMMAND_TOOL_NAME,
  createLiriDshCommandTool,
  type DshLiriCommandToolOptions,
} from './dshCommandTool';
export {
  LIRI_CATALOG_PROVIDER_ROUTES,
  buildCatalogProviderPatch,
  buildCustomProviderPatch,
  combineProviderPatches,
  mapLiriCustomProviderApi,
  writeProviderPatchFile,
  type CatalogProviderPatchBuildResult,
  type CustomProviderPatchBuildResult,
  type CustomProviderPatchProvider,
  type DshCatalogProviderInput,
  type LiriCatalogProviderRouteSpec,
  type LiriCustomProviderInput,
} from './providerPatch';
export {
  DSH_PROVIDER_ENV_MAPPINGS,
  collectDshProviderEnv,
  findDshProviderEnvName,
  type DshProviderConfigLike,
  type DshProviderEnvMapping,
} from './providerEnv';
export {
  DSH_HARDENING_DISABLED_ROWS,
  DSH_STRICT_HARDENING_DISABLED_ROWS,
  ensureHardeningPatch,
  hardeningPatchPath,
  renderHardeningPatch,
} from './hardening';
export {
  ensureProvisionedRuntime,
  nodePackageForPlatform,
  provisionRuntime,
  type EnsureProvisionedRuntimeOptions,
  type ProvisionRuntimeOptions,
  type ProvisionRuntimeResult,
} from './runtimeProvisioner';
export {
  DshRuntimeSupervisor,
  parseDshWebReadyUrl,
  redactSecrets,
  type DshRuntimeConnectInfo,
  type DshRuntimeLogEntry,
  type DshRuntimeState,
  type DshRuntimeStatus,
  type DshRuntimeSupervisorOptions,
} from './runtimeSupervisor';
export {
  isSupportedNodeVersion,
  parseNodeVersion,
  satisfiesNodeEngine,
  type SemverTuple,
} from './version';
