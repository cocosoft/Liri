/**
 * `lint:env-access` 纯核心（CFG-0 盘点 + CFG-6 棘轮门禁，2027-01-02）。
 *
 * 判据：生产源码（解析源根，排除测试/产物）中**直接读取** `process.env` /
 * `process['env']` 的代码；注释与字符串字面量内的示例不算。存量按「文件 → 处数」
 * 冻结进基线（只减不增）；`allowlist` 仅放行结构性基础设施（路径/配置/开关适配器/
 * 入口装配/插件宿主）。
 */

export type EnvAccessCategory =
  | 'bootstrap'
  | 'paths'
  | 'config-infra'
  | 'credentials'
  | 'plugin-host'
  | 'business';

export interface EnvAccessAllowRule {
  pathPrefix: string;
  reason: string;
}

export interface EnvAccessBaseline {
  version: number;
  note?: string;
  reason?: string;
  generatedAt?: string;
  allowlist: EnvAccessAllowRule[];
  /** 文件（repo 相对 POSIX）→ 直接读取处数 */
  files: Record<string, number>;
  /** CFG-0 分类盘点：每个基线文件必须有分类 + owner */
  inventory: Record<string, { category: EnvAccessCategory; owner: string }>;
  /** CFG-1/6：既有 `configManager.env('LITERAL_KEY')` 字面量 key 冻结计数（新增 key 必须登记注册表） */
  configManagerEnvKeys: Record<string, number>;
}

export interface ScannedSourceFile {
  file: string;
  text: string;
}

const DOTTED_ENV_PATTERN = /process\s*\.\s*env\b/g;
/** CFG-3 已删除的死别名（禁止在运行时代码重新引入读取/登记；历史文档/测试不在此扫描面） */
export const DEAD_LEGACY_FLAG_TOKENS = [
  'PERMISSION_CHECKS',
  'BASH_APPROVED_REVALIDATE',
  'FEATURE_PERMISSION_CHECKS',
  'FEATURE_BASH_APPROVED_REVALIDATE',
  'FEATURE_SANDBOX',
] as const;
const DEAD_LEGACY_PATTERN = new RegExp(
  `\\b(?:${DEAD_LEGACY_FLAG_TOKENS.join('|')})\\b`,
  'g'
);

/** 扫描运行时代码中重新出现的死别名 token（忽略注释与字符串字面量） */
export function findDeadLegacyFlagReferences(
  files: readonly ScannedSourceFile[]
): Array<{ file: string; token: string }> {
  const hits: Array<{ file: string; token: string }> = [];
  for (const f of files) {
    // 死别名常以字符串形式出现（feature('PERMISSION_CHECKS') / process.env['FEATURE_SANDBOX']）
    // ⇒ 只剥注释、保留字符串字面量再匹配。
    const code = stripCommentsOnly(f.text);
    for (const m of code.matchAll(DEAD_LEGACY_PATTERN)) {
      hits.push({ file: f.file, token: m[0] });
    }
  }
  return hits;
}
const BRACKET_ENV_PATTERN = /process\s*\[\s*['"]env['"]\s*\]/g;

/** 仅剥注释（保留字符串字面量）——供方括号写法 `process['env']` 扫描 */
function stripCommentsOnly(source: string): string {
  let out = '';
  let i = 0;
  const n = source.length;
  type State = 'code' | 'line' | 'block';
  let state: State = 'code';
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1] ?? '';
    if (state === 'code') {
      if (ch === '/' && next === '/') {
        state = 'line';
        i += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        state = 'block';
        i += 2;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        const quote = ch;
        out += ch;
        i++;
        while (i < n) {
          const c = source[i];
          out += c;
          if (c === '\\') {
            const nxt = source[i + 1];
            if (nxt !== undefined) out += nxt;
            i += 2;
            continue;
          }
          i++;
          if (c === quote) break;
        }
        continue;
      }
      out += ch;
      i++;
      continue;
    }
    if (state === 'line') {
      if (ch === '\n') {
        state = 'code';
        out += '\n';
      }
      i++;
      continue;
    }
    // block
    if (ch === '*' && next === '/') {
      state = 'code';
      i += 2;
      continue;
    }
    if (ch === '\n') out += '\n';
    i++;
  }
  return out;
}

/** 默认白名单：仅结构性基础设施；其余存量冻结在基线、新增一律阻断 */
export const DEFAULT_ENV_ACCESS_ALLOWLIST: readonly EnvAccessAllowRule[] = [
  {
    pathPrefix: 'packages/infra/src/environment/',
    reason: '路径/环境解析唯一入口（resolveHome/ProjectRoot/DataDir 等）',
  },
  {
    pathPrefix: 'packages/infra/src/config/',
    reason:
      '配置基础设施本体（ConfigManager / RuntimeConfigRegistry / EnvVarResolver）',
  },
  {
    pathPrefix: 'packages/infra/src/featureflags/',
    reason: '功能开关 env 适配器（FEATURE_* 覆盖读取点）',
  },
  {
    pathPrefix: 'packages/kernel/src/core/featureFlags.ts',
    reason:
      'kernel 层特性开关 env 适配器（FEATURE_* / 构建变体；kernel 为最底层，不依赖 infra config）',
  },
  {
    pathPrefix: 'packages/kernel/src/core/ports.ts',
    reason:
      'kernel 核心端口解析的环境默认注入点（kernel 为最底层，不依赖 infra config）',
  },
  {
    pathPrefix: 'packages/kernel/src/core/utils/Performance.ts',
    reason:
      'kernel 性能开关的环境默认读取（NODE_ENV；kernel 为最底层，不依赖 infra config）',
  },
  {
    pathPrefix: 'app/src/entrypoints/',
    reason: '启动/入口参数与环境装配白名单',
  },
  {
    pathPrefix: 'app/src/bootstrap/',
    reason: '启动引导参数与环境装配白名单',
  },
  {
    pathPrefix: 'app/src/main.ts',
    reason: '进程入口（启动参数/环境最早期读取）',
  },
  {
    pathPrefix: 'app/src/pyapp.ts',
    reason: '进程入口（启动参数/环境最早期读取）',
  },
  {
    pathPrefix: 'app/src/mainLaunchFlow.ts',
    reason:
      '启动引导（加载配置前注入 LIRI_HOME 数据根目录并编排启动模式；bootstrap 边界）',
  },
  {
    pathPrefix: 'packages/plugins/src/plugins/host/',
    reason: '插件宿主 env 隔离/子进程环境透传边界',
  },
  {
    pathPrefix: 'packages/infra/src/monitoring/instrumentation.ts',
    reason: 'OpenTelemetry 标准 OTEL_* 环境变量契约（R05-012 已登记例外）',
  },
  {
    pathPrefix: 'packages/infra/src/monitoring/logs/config/LogConfig.ts',
    reason: '日志配置层（LOG_* / NODE_ENV 读取点）',
  },
  {
    pathPrefix: 'packages/infra/src/constants/defaults.ts',
    reason: '常量默认值 env 读取适配器（无环低层默认表）',
  },
  {
    pathPrefix: 'packages/infra/src/constants/common.ts',
    reason:
      '常量层 APP_VERSION 环境读取（constants 为无依赖低层；避免 constants→utils→environment→constants 内环）',
  },
  {
    pathPrefix: 'packages/infra/src/constants/taskLimits.ts',
    reason:
      '任务并发/规模上限常量层的 env 读取（文件为无依赖 leaf，避免 constants→utils→environment→constants 内环）',
  },
  {
    pathPrefix: 'packages/infra/src/utils/envAccess.ts',
    reason: 'infra 低层 env 读取适配器（与 configManager.env 等价，解环单点）',
  },
  {
    pathPrefix: 'packages/infra/src/utils/envUtils.ts',
    reason: 'infra env 解析工具（类型化解析辅助，属配置基础设施层）',
  },
  {
    pathPrefix: 'app/src/commands/logout/logout.ts',
    reason: 'CLI 登出清理认证令牌 env（R05-012 已登记 CLI 认证边界）',
  },
  {
    pathPrefix: 'app/src/cli/handlers/utilHandler.ts',
    reason: 'CLI 调试环境变量开关/子进程 env 展示边界',
  },
  {
    pathPrefix: 'app/src/acp/client.ts',
    reason:
      'ACP 客户端子进程 spawn 环境透传边界（spawn env 快照/剥离 keys；acp 为 core 层，不依赖 infra config）',
  },
  {
    pathPrefix: 'app/src/ink/utils/env.ts',
    reason:
      'Ink UI 层环境读取适配器（UI 层不依赖 infra config；ink 组件统一经此读取）',
  },
  {
    pathPrefix: 'packages/plugins/src/plugins/utils/pluginSignature.ts',
    reason: '第三方插件签名信任锚/开关环境读取边界（T25-08 安全凭据适配器）',
  },
];

/**
 * 平台 / 终端环境事实（CFG-1/6，2027-01-02）。
 *
 * 由 OS / shell / 终端注入（NODE_ENV、PATH、APPDATA、TERM_PROGRAM、TMUX 等），
 * **不属于应用配置**：不进 `RUNTIME_CONFIG_DEFINITIONS`，`configManager.env('...')`
 * 读取这些 key 既不算未登记配置，也不计入 `configManagerEnvKeys` 基线。
 * 仅收标准 OS / shell / 终端键（统一大写存储、比较时大小写不敏感）；Liri 自有配置
 * （`LIRI_*` / `FEATURE_*` / `DEBUG_*` / `PYAPP_*` 等）不在此列，仍须登记注册表。
 */
export const PLATFORM_ENV_KEYS: ReadonlySet<string> = new Set([
  // 运行时模式
  'NODE_ENV',
  // OS / shell 基础
  'PATH',
  'PATHEXT',
  'COMSPEC',
  'SHELL',
  'HOME',
  'USERPROFILE',
  'USERNAME',
  'COMPUTERNAME',
  'HOSTNAME',
  'TEMP',
  'TMP',
  'TMPDIR',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'PROGRAMDATA',
  'APPDATA',
  'LOCALAPPDATA',
  // 终端 / 会话
  'TERM',
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'COLORTERM',
  'TMUX',
  'WT_SESSION',
  'STY',
  'KITTY_WINDOW_ID',
  'LC_TERMINAL',
  'MSYSTEM',
  'VTE_VERSION',
  'ZED_TERM',
  'CONEMUANSI',
  'CONEMUPID',
  'CONEMUTASK',
  'SSH_CONNECTION',
  'VISUAL',
  'EDITOR',
  // 区域设置
  'LANG',
  'LC_ALL',
  'LC_MESSAGES',
]);

/** 是否为平台/终端环境事实 key（大小写不敏感） */
export function isPlatformEnvKey(key: string): boolean {
  return PLATFORM_ENV_KEYS.has(key.toUpperCase());
}

/**
 * 剥离注释与字符串/模板字面量内容（保留换行与引号占位），使扫描只命中真实代码。
 * `process.env` 出现在 `${...}` 模板插值中的极少数写法会漏报（如实为只漏报口径）。
 */
export function stripCommentsAndStrings(source: string): string {
  let out = '';
  let i = 0;
  const n = source.length;
  type State = 'code' | 'line' | 'block' | 'single' | 'double' | 'template';
  let state: State = 'code';
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1] ?? '';
    if (state === 'code') {
      if (ch === '/' && next === '/') {
        state = 'line';
        i += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        state = 'block';
        i += 2;
        continue;
      }
      if (ch === "'") {
        state = 'single';
        out += ' ';
        i++;
        continue;
      }
      if (ch === '"') {
        state = 'double';
        out += ' ';
        i++;
        continue;
      }
      if (ch === '`') {
        state = 'template';
        out += ' ';
        i++;
        continue;
      }
      out += ch;
      i++;
      continue;
    }
    if (state === 'line') {
      if (ch === '\n') {
        state = 'code';
        out += '\n';
      }
      i++;
      continue;
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'code';
        i += 2;
        continue;
      }
      if (ch === '\n') out += '\n';
      i++;
      continue;
    }
    // 字符串/模板：保留换行，跳过内容；处理转义
    if (ch === '\\') {
      if (next === '\n') out += '\n';
      i += 2;
      continue;
    }
    if (ch === '\n') out += '\n';
    const quote = state === 'single' ? "'" : state === 'double' ? '"' : '`';
    if (ch === quote) {
      state = 'code';
      out += ' ';
    }
    i++;
  }
  return out;
}

/** 统计每个文件直接读取 process.env 的处数（无命中不出现） */
export function countEnvAccessesPerFile(
  files: readonly ScannedSourceFile[]
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const f of files) {
    const codeNoStrings = stripCommentsAndStrings(f.text);
    const codeNoComments = stripCommentsOnly(f.text);
    const dotted = codeNoStrings.match(DOTTED_ENV_PATTERN)?.length ?? 0;
    const bracketed = codeNoComments.match(BRACKET_ENV_PATTERN)?.length ?? 0;
    const total = dotted + bracketed;
    if (total > 0) {
      counts[f.file] = total;
    }
  }
  const sorted: Record<string, number> = {};
  for (const file of Object.keys(counts).sort()) {
    sorted[file] = counts[file];
  }
  return sorted;
}

const CONFIG_MANAGER_ENV_LITERAL_PATTERN =
  /configManager\s*\.\s*env\s*\(\s*['"]([A-Za-z0-9_]+)['"]/g;

/**
 * 统计 `configManager.env('LITERAL_KEY')` 的字面量 key 出现次数（动态 key 不计）。
 * 新字面量 key 必须先在 `RUNTIME_CONFIG_DEFINITIONS` 登记（或冻结在基线）。
 */
export function collectConfigManagerEnvLiteralKeys(
  files: readonly ScannedSourceFile[]
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const f of files) {
    const code = stripCommentsOnly(f.text);
    for (const m of code.matchAll(CONFIG_MANAGER_ENV_LITERAL_PATTERN)) {
      const key = m[1];
      counts[key] = (counts[key] ?? 0) + 1;
    }
  }
  const sorted: Record<string, number> = {};
  for (const key of Object.keys(counts).sort()) {
    sorted[key] = counts[key];
  }
  return sorted;
}

const APP_OWNER_BY_SEGMENT: Record<string, string> = {
  acp: 'acp',
  ai: 'ai',
  appState: 'app-state',
  bootstrap: 'bootstrap',
  chat: 'chat',
  clients: 'clients',
  commands: 'commands',
  context: 'context',
  entrypoints: 'bootstrap',
  extension: 'extension',
  hooks: 'ui',
  infrastructure: 'infrastructure',
  ink: 'ink',
  runtime: 'runtime',
  tasks: 'tasks',
  tools: 'tools',
  ui: 'ui',
  workspace: 'workspace',
};

/** CFG-0 盘点分类（路径→category/owner；未知落 business + 推导 owner） */
export function classifyEnvAccessPath(file: string): {
  category: EnvAccessCategory;
  owner: string;
} {
  const normalized = file.replace(/\\/g, '/');
  if (
    normalized.startsWith('app/src/entrypoints/') ||
    normalized.startsWith('app/src/bootstrap/') ||
    normalized === 'app/src/main.ts' ||
    normalized === 'app/src/pyapp.ts'
  ) {
    return { category: 'bootstrap', owner: 'bootstrap' };
  }
  if (normalized.startsWith('packages/infra/src/environment/')) {
    return { category: 'paths', owner: 'infra' };
  }
  if (
    normalized.startsWith('packages/infra/src/config/') ||
    normalized.startsWith('packages/infra/src/featureflags/')
  ) {
    return { category: 'config-infra', owner: 'infra' };
  }
  if (normalized.startsWith('packages/plugins/src/plugins/host/')) {
    return { category: 'plugin-host', owner: 'plugins' };
  }
  if (
    normalized.startsWith('packages/infra/src/oauth/') ||
    normalized.startsWith('packages/infra/src/security/') ||
    normalized.includes('/credentials/') ||
    normalized.startsWith('app/src/ai/providers/')
  ) {
    return {
      category: 'credentials',
      owner: normalized.startsWith('app/src/') ? 'ai' : 'infra',
    };
  }
  if (normalized.startsWith('app/src/')) {
    const segments = normalized.split('/');
    const seg = segments[2] ?? '';
    const owner =
      segments.length > 3 ? (APP_OWNER_BY_SEGMENT[seg] ?? seg ?? 'app') : 'app';
    return { category: 'business', owner: owner || 'app' };
  }
  if (normalized.startsWith('packages/')) {
    // packages/<pkg>/src/...（或兼容 packages/<pkg>/...）
    const parts = normalized.split('/');
    const pkgIndex = parts[1] === 'packages' ? 1 : 0;
    const pkg = parts[pkgIndex + 1] ?? 'packages';
    return { category: 'business', owner: pkg };
  }
  return { category: 'business', owner: 'unknown' };
}

function isAllowlisted(
  file: string,
  allowlist: readonly EnvAccessAllowRule[]
): boolean {
  return allowlist.some(
    (rule) => file === rule.pathPrefix || file.startsWith(rule.pathPrefix)
  );
}

export interface EnvAccessEvaluation {
  violations: string[];
  shrinkable: string[];
  allowlisted: string[];
}

/** 棘轮评估：新增文件/增量/未分类基线 ⇒ violations；基线缩减 ⇒ shrinkable */
export function evaluateEnvAccess(
  currentCounts: Readonly<Record<string, number>>,
  baseline: EnvAccessBaseline,
  registeredEnvVars: ReadonlySet<string> = new Set(),
  currentConfigManagerKeys: Readonly<Record<string, number>> = {}
): EnvAccessEvaluation {
  const violations: string[] = [];
  const shrinkable: string[] = [];
  const allowlisted: string[] = [];

  if (!Array.isArray(baseline.allowlist)) {
    violations.push('基线缺少 allowlist 数组（fail-closed）');
  }
  if (!baseline.files || typeof baseline.files !== 'object') {
    violations.push('基线缺少 files 映射（fail-closed）');
  }
  if (!baseline.inventory || typeof baseline.inventory !== 'object') {
    violations.push('基线缺少 inventory 分类盘点（fail-closed）');
  }
  if (
    !baseline.configManagerEnvKeys ||
    typeof baseline.configManagerEnvKeys !== 'object'
  ) {
    violations.push(
      '基线缺少 configManagerEnvKeys 字面量 key 基线（fail-closed）'
    );
  }
  if (violations.length > 0) {
    return { violations, shrinkable, allowlisted };
  }

  const allowlist = baseline.allowlist ?? [];
  const baselineFiles = baseline.files ?? {};
  const inventory = baseline.inventory ?? {};
  const baselineConfigKeys = baseline.configManagerEnvKeys ?? {};

  // CFG-1/6：configManager.env 字面量 key 新增且未登记注册表 ⇒ 阻断
  for (const key of Object.keys(currentConfigManagerKeys).sort()) {
    if (registeredEnvVars.has(key)) continue;
    if (isPlatformEnvKey(key)) continue;
    if (Object.prototype.hasOwnProperty.call(baselineConfigKeys, key)) continue;
    violations.push(
      `新增未登记配置 key：configManager.env('${key}')（${currentConfigManagerKeys[key]} 处）—— 先在 packages/infra/src/config/runtimeConfigRegistry.ts 登记 envVar 并改用 getRuntimeConfig`
    );
  }

  // 基线每个文件必须有合法分类（CFG-0：无未分类）
  for (const file of Object.keys(baselineFiles)) {
    const item = inventory[file];
    if (!item || !item.category || !item.owner?.trim()) {
      violations.push(`基线文件未分类（缺 inventory.category/owner）：${file}`);
    }
  }

  for (const file of Object.keys(currentCounts).sort()) {
    if (isAllowlisted(file, allowlist)) {
      allowlisted.push(file);
      continue;
    }
    const count = currentCounts[file];
    const allowed = baselineFiles[file];
    if (allowed === undefined) {
      violations.push(
        `新增直接 process.env 读取（未在基线）：${file}（${count} 处）—— 改用已登记运行时配置 accessor 或申请 allowlist/review`
      );
    } else if (count > allowed) {
      violations.push(
        `直接 process.env 读取增加：${file}（基线 ${allowed} → 当前 ${count}，新增 ${
          count - allowed
        } 处）`
      );
    }
  }

  for (const file of Object.keys(baselineFiles).sort()) {
    if (isAllowlisted(file, allowlist)) continue;
    const count = currentCounts[file] ?? 0;
    if (count < baselineFiles[file]) {
      shrinkable.push(file);
    }
  }

  return { violations, shrinkable, allowlisted };
}

/** 生成基线（供 `--update --reason` 使用）；allowlist 文件不进基线 */
export function buildEnvAccessBaseline(
  currentCounts: Readonly<Record<string, number>>,
  allowlist: readonly EnvAccessAllowRule[],
  reason: string,
  configManagerEnvKeys: Readonly<Record<string, number>> = {},
  now: Date = new Date()
): EnvAccessBaseline {
  const files: Record<string, number> = {};
  const inventory: EnvAccessBaseline['inventory'] = {};
  for (const file of Object.keys(currentCounts).sort()) {
    if (isAllowlisted(file, allowlist)) continue;
    files[file] = currentCounts[file];
    inventory[file] = classifyEnvAccessPath(file);
  }
  const keys: Record<string, number> = {};
  for (const key of Object.keys(configManagerEnvKeys).sort()) {
    if (isPlatformEnvKey(key)) continue;
    keys[key] = configManagerEnvKeys[key];
  }
  return {
    version: 1,
    note: '直接 process.env 读取棘轮基线（CFG-6）：只减不增；新增读取必须走已登记 RuntimeConfig accessor，或显式评估后调整 allowlist（结构白名单）/基线（需 --reason）。inventory 为 CFG-0 分类盘点（无未分类）；configManagerEnvKeys 冻结既有字面量配置 key（新 key 必须登记注册表）。',
    reason,
    generatedAt: now.toISOString(),
    allowlist: [...allowlist],
    files,
    inventory,
    configManagerEnvKeys: keys,
  };
}
