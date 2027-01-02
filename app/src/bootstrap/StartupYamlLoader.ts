/**
 * startup.yaml 加载器
 * 提供纯内置 YAML 解析 + 文件加载 + 校验能力
 */

import { readFileSync, existsSync } from 'fs';
import { join, resolve } from 'path';
import { getLogger } from '@openliri/infra/monitoring/logs/Logger';
import { getRuntimeConfig } from '@openliri/infra/config';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { handleError } from '@openliri/infra/error';
import type {
  StartupConfig,
  PluginSource,
  StartupModulesConfig,
} from './StartupConfig.js';
import { DEFAULT_STARTUP_CONFIG } from './StartupConfig.js';

const logger = getLogger('bootstrap:startup-yaml-loader');

/** 搜索路径优先级 */
const SEARCH_PATHS = ['.', 'config', 'conf'];

/** 文件名候选 */
const FILE_NAMES = ['startup.yaml', 'startup.yml'];

/**
 * YAML 解析错误
 */
export class YamlParseError extends AppError {
  constructor(message: string, line?: number) {
    super(
      line !== undefined ? `第 ${line} 行: ${message}` : message,
      ErrorCategory.CONFIGURATION,
      ErrorSeverity.HIGH
    );
    this.name = 'YamlParseError';
  }
}

/**
 * 启动配置加载结果
 */
export interface StartupLoadResult {
  config: StartupConfig;
  sourcePath: string | null;
  found: boolean;
  parseErrors: string[];
}

/**
 * 从启动配置加载结果提取 modules 启停配置（A1）
 *
 * 非法 `modules` 配置（类型错误）在 validateConfig 记入 parseErrors，此处 fail-fast 阻断启动，
 * 避免 `mergeModules` 静默忽略非法值后变成「全启用」。
 */
export function extractModuleEnablementConfig(
  result: StartupLoadResult
): StartupModulesConfig | undefined {
  const moduleErrors = result.parseErrors.filter(
    (error) => error.startsWith('modules') || error.startsWith('profile')
  );
  if (moduleErrors.length > 0) {
    throw new AppError(
      `startup.yaml 的 modules 配置非法: ${moduleErrors.join('；')}`,
      ErrorCategory.CONFIGURATION,
      ErrorSeverity.HIGH,
      'MODULE_ENABLEMENT_INVALID_CONFIG',
      { errors: moduleErrors }
    );
  }
  const modules = result.config.modules;
  if (!modules) return undefined;
  const enabled = modules.enabled ?? [];
  const disabled = modules.disabled ?? [];
  // 默认配置的 modules 段为空数组 ⇒ 视为「未配置」，退回 undefined（全启用语义）
  if (enabled.length === 0 && disabled.length === 0) return undefined;
  return { enabled, disabled };
}

// ============================================================
// YAML 解析器（纯内置实现，支持嵌套/数组/多行）
// ============================================================

interface YamlToken {
  indent: number;
  key: string;
  value: string;
  isArray: boolean;
  line: number;
}

/**
 * YAML 词法分析：将 YAML 文本拆解为扁平 Token 序列
 */
function tokenize(content: string): YamlToken[] {
  const tokens: YamlToken[] = [];
  const lines = content.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const stripped = rawLine.trim();

    // 跳过空行和注释
    if (!stripped || stripped.startsWith('#')) continue;

    // 计算缩进（仅空格）
    const indent = rawLine.length - rawLine.trimStart().length;

    // 数组项：以 "- " 开头
    if (stripped.startsWith('- ')) {
      const arrayContent = stripped.slice(2).trim();
      const colonIdx = findColon(arrayContent);

      if (colonIdx >= 0) {
        const key = arrayContent.slice(0, colonIdx).trim();
        const value = arrayContent.slice(colonIdx + 1).trim();
        tokens.push({
          indent: indent + 2,
          key,
          value,
          isArray: false,
          line: i + 1,
        });
      } else {
        // 纯数组值
        tokens.push({
          indent,
          key: '',
          value: arrayContent,
          isArray: true,
          line: i + 1,
        });
      }
      continue;
    }

    // 普通键值对
    const colonIdx = findColon(stripped);
    if (colonIdx < 0) continue;

    const key = stripped.slice(0, colonIdx).trim();
    const value = stripped.slice(colonIdx + 1).trim();

    tokens.push({ indent, key, value, isArray: false, line: i + 1 });
  }

  return tokens;
}

/**
 * 查找主冒号位置（跳过引号内的冒号）
 */
function findColon(line: string): number {
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === ':' && !inSingle && !inDouble) return i;
  }

  return -1;
}

/**
 * 将 Token 序列构建为嵌套对象
 */
function buildTree(tokens: YamlToken[]): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  const stack: Array<{ indent: number; obj: Record<string, unknown> }> = [
    { indent: -1, obj: root },
  ];

  for (const token of tokens) {
    // 弹出缩进更大的层级
    while (stack.length > 1 && token.indent <= stack[stack.length - 1].indent) {
      stack.pop();
    }

    const current = stack[stack.length - 1].obj;

    if (token.isArray) {
      // 纯数组值
      ensureArray(current, '__array__').push(parseScalar(token.value));
      continue;
    }

    // 有值 => 标量
    if (token.value !== '' && token.value !== '|' && token.value !== '>') {
      current[token.key] = parseScalar(token.value);
      continue;
    }

    // 无值或块指示符 => 嵌套对象
    const nested: Record<string, unknown> = {};
    current[token.key] = nested;
    stack.push({ indent: token.indent, obj: nested });
  }

  return root;
}

/**
 * 确保对象中指定键为数组
 */
function ensureArray(obj: Record<string, unknown>, key: string): unknown[] {
  if (!Array.isArray(obj[key])) {
    obj[key] = [];
  }
  return obj[key] as unknown[];
}

/**
 * 解析 YAML 标量值
 */
function parseScalar(value: string): unknown {
  const trimmed = value.trim();

  // 空值
  if (!trimmed) return null;

  // null
  if (trimmed === 'null' || trimmed === '~') return null;

  // 布尔
  if (trimmed === 'true' || trimmed === 'yes' || trimmed === 'on') return true;
  if (trimmed === 'false' || trimmed === 'no' || trimmed === 'off')
    return false;

  // 数字
  const num = Number(trimmed);
  if (!isNaN(num) && trimmed !== '' && !isHexColor(trimmed)) return num;

  // 去除引号
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }

  return trimmed;
}

/**
 * 检查是否为十六进制颜色（避免将 #abc123 解析为 NaN）
 */
function isHexColor(value: string): boolean {
  return /^#[0-9a-fA-F]{3,8}$/.test(value);
}

/**
 * 将数组展平：将 __array__ 结构的嵌套对象转为数组
 */
function normalizeArrays(
  obj: Record<string, unknown>
): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(obj)) {
    if (key === '__array__') {
      continue;
    }

    if (Array.isArray(value)) {
      result[key] = value;
    } else if (value && typeof value === 'object') {
      const nested = value as Record<string, unknown>;

      // 检测是否为数组结构（只有 __array__ 键的对象）
      if (Object.keys(nested).length === 1 && '__array__' in nested) {
        result[key] = nested.__array__;
      } else {
        // 递归检测子对象中是否有数组
        const childHasArray = Object.values(nested).some(
          (v) =>
            v &&
            typeof v === 'object' &&
            '__array__' in (v as Record<string, unknown>)
        );

        if (childHasArray) {
          result[key] = normalizeArrays(nested);

          // 再次检查是否变成纯数组
          const normalized = result[key] as Record<string, unknown>;
          if (
            Object.keys(normalized).length === 1 &&
            '__array__' in normalized
          ) {
            result[key] = normalized.__array__;
          }
        } else {
          result[key] = normalizeArrays(nested);
        }
      }
    } else {
      result[key] = value;
    }
  }

  return result;
}

/**
 * 将后处理数组项合并：将纯数组值归入最近的父数组
 * 例如：
 *   channels:
 *     - websocket
 *     - telegram
 */
function postProcessArrays(
  obj: Record<string, unknown>
): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(obj)) {
    if (value && typeof value === 'object') {
      if (Array.isArray(value)) {
        result[key] = value;
      } else {
        const nested = postProcessArrays(value as Record<string, unknown>);
        result[key] = nested;
      }
    } else {
      result[key] = value;
    }
  }

  return result;
}

/**
 * 解析 YAML 文本为通用对象
 */
export function parseYaml(content: string): Record<string, unknown> {
  const tokens = tokenize(content);
  const tree = buildTree(tokens);
  const normalized = normalizeArrays(postProcessArrays(tree));
  return normalized;
}

// ============================================================
// 启动配置加载器
// ============================================================

/**
 * 搜索 startup.yaml 文件
 */
function findStartupFile(): string | null {
  const cwd = getRuntimeConfig<string>('paths.projectDir') || process.cwd();

  for (const dir of SEARCH_PATHS) {
    for (const name of FILE_NAMES) {
      const fullPath = join(cwd, dir, name);
      if (existsSync(fullPath)) {
        return resolve(fullPath);
      }
    }
  }

  return null;
}

/** A5：按 profile 名搜索 `startup.<profile>.yaml/.yml`（与 startup.yaml 同搜索路径） */
function findProfileFile(profile: string): string | null {
  const cwd = getRuntimeConfig<string>('paths.projectDir') || process.cwd();
  const names = [`startup.${profile}.yaml`, `startup.${profile}.yml`];

  for (const dir of SEARCH_PATHS) {
    for (const name of names) {
      const fullPath = join(cwd, dir, name);
      if (existsSync(fullPath)) {
        return resolve(fullPath);
      }
    }
  }

  return null;
}

/**
 * A5：加载并校验 profile 叠加文件（仅模块/插件段参与合并；类型非法记入 errors 并 fail-fast）
 */
function loadProfileOverlay(
  profile: string,
  errors: string[]
): Record<string, unknown> | undefined {
  if (!/^[a-zA-Z0-9_-]+$/.test(profile)) {
    errors.push('profile 只能包含字母、数字、下划线和连字符');
    return undefined;
  }
  const profilePath = findProfileFile(profile);
  if (!profilePath) {
    const message = `profile 配置文件不存在: startup.${profile}.yaml/.yml`;
    errors.push(message);
    logger.warning(message);
    return undefined;
  }
  try {
    const parsed = parseYaml(readFileSync(profilePath, 'utf-8'));
    const profileErrors = validateConfig(parsed).map(
      (error) => `${error} (profile: ${profile})`
    );
    errors.push(...profileErrors);
    logger.info(`已加载 profile 配置: ${profilePath}`, { profile });
    return parsed;
  } catch (err) {
    // @ignore-catch — 解析失败记入 errors（profile 前缀）并由 extractModuleEnablementConfig fail-fast 阻断
    errors.push(`profile 配置解析失败 (${profile}): ${String(err)}`);
    return undefined;
  }
}

/**
 * 校验必填字段
 */
function validateConfig(raw: Record<string, unknown>): string[] {
  const errors: string[] = [];

  if (raw.mode !== undefined) {
    const validModes = ['cli', 'repl', 'mcp', 'daemon'];
    if (!validModes.includes(String(raw.mode))) {
      errors.push(
        `无效的 mode 值: "${raw.mode}"，有效值: ${validModes.join(', ')}`
      );
    }
  }

  if (
    raw.version !== undefined &&
    (typeof raw.version !== 'number' || raw.version < 1)
  ) {
    errors.push('version 必须为正整数');
  }

  if (raw.debug !== undefined && typeof raw.debug !== 'boolean') {
    errors.push('debug 必须为布尔值');
  }

  if (raw.verbose !== undefined && typeof raw.verbose !== 'boolean') {
    errors.push('verbose 必须为布尔值');
  }

  if (raw.profile !== undefined) {
    if (typeof raw.profile !== 'string' || raw.profile.trim() === '') {
      errors.push('profile 必须为非空字符串');
    } else if (!/^[a-zA-Z0-9_-]+$/.test(raw.profile.trim())) {
      errors.push('profile 只能包含字母、数字、下划线和连字符');
    }
  }

  if (raw.modules !== undefined) {
    const modules = raw.modules;
    if (
      modules === null ||
      typeof modules !== 'object' ||
      Array.isArray(modules)
    ) {
      errors.push('modules 必须为对象');
    } else {
      const m = modules as Record<string, unknown>;
      for (const field of ['enabled', 'disabled'] as const) {
        const value = m[field];
        if (
          value !== undefined &&
          (!Array.isArray(value) ||
            value.some((item) => typeof item !== 'string'))
        ) {
          errors.push(`modules.${field} 必须为字符串数组`);
        }
      }
    }
  }

  return errors;
}

/** P3-2：`modules` 段合并（从 `mergeWithDefault` 逐字外移） */
function mergeModules(
  config: StartupConfig,
  parsed: Record<string, unknown>
): void {
  if (parsed.modules && typeof parsed.modules === 'object') {
    const m = parsed.modules as Record<string, unknown>;
    const modulesConfig = config.modules as NonNullable<
      StartupConfig['modules']
    >;
    if (Array.isArray(m.enabled)) modulesConfig.enabled = m.enabled as string[];
    if (Array.isArray(m.disabled))
      modulesConfig.disabled = m.disabled as string[];
  }
}

/** P3-2：`plugins` 段合并 */
function mergePlugins(
  config: StartupConfig,
  parsed: Record<string, unknown>
): void {
  if (parsed.plugins && typeof parsed.plugins === 'object') {
    const p = parsed.plugins as Record<string, unknown>;
    const pluginsConfig = config.plugins as NonNullable<
      StartupConfig['plugins']
    >;
    if (typeof p.autoLoad === 'boolean') pluginsConfig.autoLoad = p.autoLoad;
    if (Array.isArray(p.allowedSources))
      pluginsConfig.allowedSources = p.allowedSources as PluginSource[];
    if (Array.isArray(p.blacklist))
      pluginsConfig.blacklist = p.blacklist as string[];
  }
}

/** P3-2：`gateway` 段合并（含嵌套 `websocket`） */
function mergeGateway(
  config: StartupConfig,
  parsed: Record<string, unknown>
): void {
  if (parsed.gateway && typeof parsed.gateway === 'object') {
    const g = parsed.gateway as Record<string, unknown>;
    const gatewayConfig = config.gateway as NonNullable<
      StartupConfig['gateway']
    >;
    if (Array.isArray(g.enabledChannels))
      gatewayConfig.enabledChannels = g.enabledChannels as string[];
    if (Array.isArray(g.disabledChannels))
      gatewayConfig.disabledChannels = g.disabledChannels as string[];
    if (g.websocket && typeof g.websocket === 'object') {
      const ws = g.websocket as Record<string, unknown>;
      const wsConfig = gatewayConfig.websocket as NonNullable<
        typeof gatewayConfig.websocket
      >;
      if (typeof ws.enabled === 'boolean') wsConfig.enabled = ws.enabled;
      if (typeof ws.port === 'number') wsConfig.port = ws.port;
    }
  }
}

/** P3-2：`ai` 段合并 */
function mergeAi(config: StartupConfig, parsed: Record<string, unknown>): void {
  if (parsed.ai && typeof parsed.ai === 'object') {
    const a = parsed.ai as Record<string, unknown>;
    const c = config as unknown as Record<string, Record<string, unknown>>;
    if (typeof a.provider === 'string') c.ai.provider = a.provider;
    if (typeof a.model === 'string') c.ai.model = a.model;
    if (typeof a.baseUrl === 'string') c.ai.baseUrl = a.baseUrl;
  }
}

/** P3-2：`features` 段合并 */
function mergeFeatures(
  config: StartupConfig,
  parsed: Record<string, unknown>
): void {
  if (parsed.features && typeof parsed.features === 'object') {
    const f = parsed.features as Record<string, unknown>;
    const c = config as unknown as Record<string, Record<string, unknown>>;
    if (typeof f.autoCompact === 'boolean')
      c.features.autoCompact = f.autoCompact;
    if (typeof f.telemetry === 'boolean') c.features.telemetry = f.telemetry;
    if (typeof f.fileCheckpointing === 'boolean')
      c.features.fileCheckpointing = f.fileCheckpointing;
    if (typeof f.terminalProgressBar === 'boolean')
      c.features.terminalProgressBar = f.terminalProgressBar;
  }
}

/** P3-2：`performance` 段合并 */
function mergePerformance(
  config: StartupConfig,
  parsed: Record<string, unknown>
): void {
  if (parsed.performance && typeof parsed.performance === 'object') {
    const perf = parsed.performance as Record<string, unknown>;
    const c = config as unknown as Record<string, Record<string, unknown>>;
    if (typeof perf.startupTimeoutMs === 'number')
      c.performance.startupTimeoutMs = perf.startupTimeoutMs;
    if (typeof perf.deferredPrefetch === 'boolean')
      c.performance.deferredPrefetch = perf.deferredPrefetch;
  }
}

/** P3-2：`security` 段合并 */
function mergeSecurity(
  config: StartupConfig,
  parsed: Record<string, unknown>
): void {
  if (parsed.security && typeof parsed.security === 'object') {
    const s = parsed.security as Record<string, unknown>;
    const c = config as unknown as Record<string, Record<string, unknown>>;
    if (typeof s.sandboxIsolation === 'string')
      c.security.sandboxIsolation = s.sandboxIsolation;
    if (typeof s.mtlsEnabled === 'boolean')
      c.security.mtlsEnabled = s.mtlsEnabled;
    if (typeof s.permissionLevel === 'string')
      c.security.permissionLevel = s.permissionLevel;
  }
}

/**
 * 深拷贝默认配置（避免浅拷贝导致 merge* 就地改写 DEFAULT_STARTUP_CONFIG 的嵌套对象，
 * 使多次 loadStartupConfig 之间/测试之间互相污染 —— A1 模块启停配置复验时实测暴露）
 */
function cloneStartupConfig(config: StartupConfig): StartupConfig {
  return JSON.parse(JSON.stringify(config)) as StartupConfig;
}

/**
 * 将解析后的对象合并到默认配置
 * @param parsed startup.yaml 解析结果
 * @param profileParsed A5：profile 叠加文件解析结果（仅 modules/plugins 段，优先级低于 startup.yaml）
 * @param effectiveProfile A5：最终生效的 profile 名（环境变量 LIRI_PROFILE > startup.yaml）
 */
function mergeWithDefault(
  parsed: Record<string, unknown>,
  profileParsed?: Record<string, unknown>,
  effectiveProfile?: string
): StartupConfig {
  const config = cloneStartupConfig(DEFAULT_STARTUP_CONFIG);

  // A5：优先级 默认 < profile < startup.yaml（字段级覆盖：后层出现的字段覆盖前层）
  if (profileParsed) {
    mergeModules(config, profileParsed);
    mergePlugins(config, profileParsed);
  }

  if (typeof parsed.version === 'number') config.version = parsed.version;
  if (typeof parsed.mode === 'string')
    config.mode = parsed.mode as StartupConfig['mode'];
  if (typeof parsed.debug === 'boolean') config.debug = parsed.debug;
  if (typeof parsed.verbose === 'boolean') config.verbose = parsed.verbose;
  if (effectiveProfile) config.profile = effectiveProfile;
  else if (typeof parsed.profile === 'string' && parsed.profile.trim()) {
    config.profile = parsed.profile.trim();
  }

  // P3-2（复杂度清理）：各 section 合并逐块外移（类型守卫与覆盖口径逐字未变）
  mergeModules(config, parsed);
  mergePlugins(config, parsed);
  mergeGateway(config, parsed);
  mergeAi(config, parsed);
  mergeFeatures(config, parsed);
  mergePerformance(config, parsed);
  mergeSecurity(config, parsed);

  return config;
}

/**
 * 加载 startup.yaml 配置
 * 按优先级搜索路径：当前目录 → config/ → conf/
 */
export function loadStartupConfig(): StartupLoadResult {
  const result: StartupLoadResult = {
    config: cloneStartupConfig(DEFAULT_STARTUP_CONFIG),
    sourcePath: null,
    found: false,
    parseErrors: [],
  };

  try {
    const envProfile = (
      getRuntimeConfig<string>('runtime.profile') ?? ''
    ).trim();
    const filePath = findStartupFile();

    if (!filePath) {
      // A5：无 startup.yaml 但显式指定 LIRI_PROFILE 时，仍加载 profile 叠加到默认配置
      if (envProfile) {
        const profileParsed = loadProfileOverlay(
          envProfile,
          result.parseErrors
        );
        result.config = mergeWithDefault({}, profileParsed, envProfile);
        logger.info(`已加载 profile 配置（默认配置 + ${envProfile}）`);
      } else {
        logger.info('未找到 startup.yaml，使用默认配置');
      }
      return result;
    }

    const content = readFileSync(filePath, 'utf-8');
    const parsed = parseYaml(content);
    const errors = validateConfig(parsed);

    // A5：profile 选择 = 环境变量 LIRI_PROFILE 优先于 startup.yaml 的 profile 字段
    const startupProfile =
      typeof parsed.profile === 'string' ? parsed.profile.trim() : '';
    const profileName = envProfile || startupProfile;
    let profileParsed: Record<string, unknown> | undefined;
    if (profileName) {
      profileParsed = loadProfileOverlay(profileName, errors);
    }

    result.sourcePath = filePath;
    result.found = true;
    result.parseErrors = [...new Set(errors)];

    if (result.parseErrors.length > 0) {
      logger.warning('startup.yaml 配置校验发现警告', {
        errors: result.parseErrors,
      });
    }

    result.config = mergeWithDefault(
      parsed,
      profileParsed,
      profileName || undefined
    );
    logger.info(`已加载启动配置: ${filePath}`, {
      mode: result.config.mode,
      profile: result.config.profile ?? null,
      hasModules: (result.config.modules?.enabled?.length ?? 0) > 0,
    });

    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    result.parseErrors = [message];
    void handleError(err, {
      module: 'bootstrap:startupYaml',
      action: 'loadStartupConfig',
    });
    logger.error('加载 startup.yaml 失败', { error: message });
    return result;
  }
}

/**
 * 获取启动配置的简短摘要
 */
export function formatConfigSummary(config: StartupConfig): string {
  const parts: string[] = [
    `mode=${config.mode}`,
    `debug=${config.debug}`,
    `verbose=${config.verbose}`,
  ];

  if (config.profile) {
    parts.push(`profile=${config.profile}`);
  }

  if (
    config.modules &&
    config.modules.enabled &&
    config.modules.enabled.length > 0
  ) {
    parts.push(`modules=[${config.modules.enabled.join(',')}]`);
  }

  if (
    config.gateway &&
    config.gateway.enabledChannels &&
    config.gateway.enabledChannels.length > 0
  ) {
    parts.push(`gateway=[${config.gateway.enabledChannels.join(',')}]`);
  }

  if (config.ai) {
    parts.push(`ai=${config.ai.provider}/${config.ai.model}`);
  }

  return parts.join(' | ');
}
