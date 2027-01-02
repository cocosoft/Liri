/**
 * 类型化运行时配置注册表 + 单一 accessor（CFG-1，2027-01-02）。
 *
 * 目标（`.trae/specs/core-skeleton-hardening-config-env-20270101.md` §3）：
 * - 每个运行时配置 key 有 owner / 类型 / 默认值 / env 映射 / 优先级 / 是否热更新 / 敏感级别；
 * - 业务读取统一走 `getRuntimeConfig`（未登记 key fail-closed；非法值 fail-closed）；
 * - secret 不进普通 config snapshot / 日志（快照脱敏）。
 *
 * 边界（如实）：本切片先覆盖已迁移的运行时 key（Embedding 熔断 / DSH 兼容开关）；
 * YAML layer/profile 合并仍由 `ConfigManager` 负责，后续按 CFG-2 分批迁移。
 */

import { AppError, ErrorCategory, ErrorSeverity } from '../error/types.js';

export type RuntimeConfigValueType = 'string' | 'number' | 'boolean' | 'enum';

export interface RuntimeConfigKeyDefinition {
  /** 逻辑 key（唯一） */
  key: string;
  /** 责任域（模块名，不写个人） */
  owner: string;
  /** 类型 */
  type: RuntimeConfigValueType;
  /** 默认值（未配置时使用） */
  defaultValue: string | number | boolean;
  /** 对应环境变量名 */
  envVar: string;
  /** enum 合法取值（`type==='enum'` 时必填） */
  enumValues?: readonly string[];
  /** 原始 env 字符串 → enum 值的映射（用于 true/false 等历史语义归一） */
  envValueMap?: Readonly<Record<string, string>>;
  /** number 约束 */
  integer?: boolean;
  min?: number;
  max?: number;
  /** 是否支持热更新（当前仅声明元数据） */
  hotReload: boolean;
  /** 是否敏感（值为凭据；快照/日志脱敏） */
  secret: boolean;
  /** 读取优先级（固定顺序，供诊断展示） */
  precedence: readonly ['override', 'env', 'default'];
  /** 一句话说明 */
  description: string;
}

const DEFAULT_PRECEDENCE: readonly ['override', 'env', 'default'] = [
  'override',
  'env',
  'default',
];

/** 已登记运行时配置 key（唯一事实源） */
export const RUNTIME_CONFIG_DEFINITIONS: readonly RuntimeConfigKeyDefinition[] =
  [
    {
      key: 'ai.embedding.circuit.failureThreshold',
      owner: 'ai',
      type: 'number',
      defaultValue: 2,
      envVar: 'EMBEDDING_CIRCUIT_FAILURE_THRESHOLD',
      integer: true,
      min: 1,
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'Embedding 熔断失败阈值（连续失败达到即打开熔断）',
    },
    {
      key: 'ai.embedding.circuit.cooldownMs',
      owner: 'ai',
      type: 'number',
      defaultValue: 300_000,
      envVar: 'EMBEDDING_CIRCUIT_COOLDOWN_MS',
      integer: true,
      min: 1,
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'Embedding 熔断基础冷却时间（毫秒，指数退避基数）',
    },
    {
      key: 'ai.embedding.circuit.maxCooldownMs',
      owner: 'ai',
      type: 'number',
      defaultValue: 1_800_000,
      envVar: 'EMBEDDING_CIRCUIT_MAX_COOLDOWN_MS',
      integer: true,
      min: 1,
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'Embedding 熔断最大冷却时间上限（毫秒）',
    },
    {
      key: 'runtime.dshCompat.enabled',
      owner: 'runtime',
      type: 'enum',
      defaultValue: 'auto',
      envVar: 'LIRI_DSH_COMPAT_ENABLED',
      enumValues: ['auto', 'eager', 'disabled'],
      envValueMap: {
        '': 'auto',
        auto: 'auto',
        true: 'eager',
        eager: 'eager',
        false: 'disabled',
        disabled: 'disabled',
      },
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description:
        'DSH 兼容运行时模式：auto（按需懒启动）/ eager（启动即装配）/ disabled（关闭）',
    },
    {
      key: 'runtime.dshCompat.autoProvision',
      owner: 'runtime',
      type: 'boolean',
      defaultValue: false,
      envVar: 'LIRI_DSH_COMPAT_AUTO_PROVISION',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '是否自动预置嵌入 DSH 运行时（默认仅显式开启）',
    },
    {
      key: 'runtime.dshCompat.profile',
      owner: 'runtime',
      type: 'string',
      defaultValue: 'liri',
      envVar: 'LIRI_DSH_PROFILE',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'DSH 兼容运行时 profile 名（默认 liri）',
    },
    {
      key: 'runtime.dshCompat.hardening',
      owner: 'runtime',
      type: 'enum',
      defaultValue: 'default',
      envVar: 'LIRI_DSH_COMPAT_HARDENING',
      enumValues: ['default', 'strict', 'disabled'],
      envValueMap: {
        '': 'default',
        default: 'default',
        strict: 'strict',
        false: 'disabled',
        disabled: 'disabled',
      },
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description:
        'DSH 兼容硬化模式：default（默认硬化）/ strict（严格硬化）/ disabled（不打硬化补丁）',
    },
    {
      key: 'runtime.dshCompat.extraPatches',
      owner: 'runtime',
      type: 'string',
      defaultValue: '',
      envVar: 'LIRI_DSH_COMPAT_EXTRA_PATCHES',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'DSH 兼容额外 --patch 覆盖层路径（路径分隔符分隔）',
    },
    {
      key: 'extension.allowGithubPacks',
      owner: 'extension',
      type: 'boolean',
      defaultValue: false,
      envVar: 'LIRI_ALLOW_GITHUB_PACKS',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '是否允许从 GitHub 安装扩展包（开发/显式授权开关）',
    },
    {
      key: 'ai.anthropic.apiKey',
      owner: 'ai',
      type: 'string',
      defaultValue: '',
      envVar: 'ANTHROPIC_API_KEY',
      hotReload: false,
      secret: true,
      precedence: DEFAULT_PRECEDENCE,
      description: 'Anthropic API Key（凭据，禁止写入普通配置快照/日志）',
    },
    {
      key: 'ai.replicate.apiToken',
      owner: 'ai',
      type: 'string',
      defaultValue: '',
      envVar: 'REPLICATE_API_TOKEN',
      hotReload: false,
      secret: true,
      precedence: DEFAULT_PRECEDENCE,
      description: 'Replicate API Token（凭据，禁止写入普通配置快照/日志）',
    },
    {
      key: 'ai.stability.apiKey',
      owner: 'ai',
      type: 'string',
      defaultValue: '',
      envVar: 'STABILITY_API_KEY',
      hotReload: false,
      secret: true,
      precedence: DEFAULT_PRECEDENCE,
      description: 'Stability AI API Key（凭据，禁止写入普通配置快照/日志）',
    },
    {
      key: 'promptSuggestion.nonInteractive',
      owner: 'promptSuggestion',
      type: 'boolean',
      defaultValue: false,
      envVar: 'PYAPP_NON_INTERACTIVE',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description:
        '是否非交互会话（非交互模式下关闭 Prompt Suggestion 自动启用；默认 false）',
    },
    {
      key: 'infrastructure.http.tenantSelfRegister',
      owner: 'infrastructure',
      type: 'boolean',
      defaultValue: false,
      envVar: 'LIRI_TENANT_SELF_REGISTER',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description:
        '是否允许注册时自报租户（LIRI_TENANT_SELF_REGISTER=1 开启；默认关闭）',
    },
    {
      key: 'infrastructure.http.allowPublicRegister',
      owner: 'infrastructure',
      type: 'boolean',
      defaultValue: false,
      envVar: 'LIRI_ALLOW_PUBLIC_REGISTER',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description:
        '暴露部署是否允许公开注册（LIRI_ALLOW_PUBLIC_REGISTER=1|true 开启；默认 fail-closed）',
    },
    {
      key: 'auth.adminPassword',
      owner: 'infrastructure',
      type: 'string',
      defaultValue: '',
      envVar: 'LIRI_ADMIN_PASSWORD',
      hotReload: false,
      secret: true,
      precedence: DEFAULT_PRECEDENCE,
      description:
        '首次启动播种 admin 账号的口令（仅当设置且尚无用户时生效；凭据，禁止进入快照）',
    },
    {
      key: 'onboarding.recommendedProvider',
      owner: 'commands',
      type: 'string',
      defaultValue: '',
      envVar: 'LIRI_RECOMMENDED_PROVIDER',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '引导时推荐的模型供应商（需在 PROVIDER_INFO 中；空 = 自动探测）',
    },
    {
      key: 'infrastructure.http.projectUploadMaxBytes',
      owner: 'infrastructure',
      type: 'number',
      defaultValue: 20971520,
      envVar: 'LIRI_PROJECT_UPLOAD_MAX_BYTES',
      integer: true,
      min: 1,
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description:
        '项目文件上传请求体上限（字节，默认 20MB；base64 解码前预检）',
    },
    {
      key: 'chat.reactLoop.maxDurationMs',
      owner: 'chat',
      type: 'number',
      defaultValue: 10800000,
      envVar: 'REACT_LOOP_MAX_DURATION_MS',
      integer: true,
      min: 0,
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description:
        'ReAct 会话级总时长上限（毫秒；默认 3h；0 表示沿用默认）',
    },
    {
      key: 'tasks.pdca.runMaxTokens',
      owner: 'tasks',
      type: 'number',
      defaultValue: 0,
      envVar: 'PDCA_RUN_MAX_TOKENS',
      integer: true,
      min: 0,
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'PDCA run 级 token 总账上限（0 = 不启用；默认 0）',
    },
    {
      key: 'ai.openai.apiKey',
      owner: 'ai',
      type: 'string',
      defaultValue: '',
      envVar: 'OPENAI_API_KEY',
      hotReload: false,
      secret: true,
      precedence: DEFAULT_PRECEDENCE,
      description: 'OpenAI API Key（凭据，禁止写入普通配置快照/日志）',
    },
    {
      key: 'ai.deepseek.apiKey',
      owner: 'ai',
      type: 'string',
      defaultValue: '',
      envVar: 'DEEPSEEK_API_KEY',
      hotReload: false,
      secret: true,
      precedence: DEFAULT_PRECEDENCE,
      description: 'DeepSeek API Key（凭据，禁止写入普通配置快照/日志）',
    },
    {
      key: 'promptSuggestion.debug',
      owner: 'promptSuggestion',
      type: 'boolean',
      defaultValue: false,
      envVar: 'DEBUG_PROMPT_SUGGESTION',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'Prompt Suggestion 调试日志开关（默认关闭）',
    },
    {
      key: 'promptSuggestion.debugSpeculation',
      owner: 'promptSuggestion',
      type: 'string',
      defaultValue: '',
      envVar: 'DEBUG_SPECULATION',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description:
        'Speculation 调试开关（原始字符串：true = 调试日志，false = 禁用 speculation，其他/空 = 默认）',
    },
    {
      key: 'ai.disableThinking',
      owner: 'ai',
      type: 'boolean',
      defaultValue: false,
      envVar: 'DISABLE_THINKING',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '禁用默认 thinking 预算（默认 false 表示启用）',
    },
    {
      key: 'paths.projectDir',
      owner: 'infra',
      type: 'string',
      defaultValue: '',
      envVar: 'LIRI_PROJECT_DIR',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '项目根目录覆盖（空 = 由调用方回退 process.cwd()）',
    },
    {
      key: 'runtime.appVersion',
      owner: 'runtime',
      type: 'string',
      defaultValue: '',
      envVar: 'APP_VERSION',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '应用版本号覆盖（空 = 由调用方回退包版本/0.0.0）',
    },
    {
      key: 'runtime.userType',
      owner: 'runtime',
      type: 'string',
      defaultValue: '',
      envVar: 'USER_TYPE',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '用户类型（如 ant / external；空 = 未设置）',
    },
    {
      key: 'ai.maxThinkingTokens',
      owner: 'ai',
      type: 'string',
      defaultValue: '',
      envVar: 'MAX_THINKING_TOKENS',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'thinking token 上限（原始字符串，调用方 parseInt 后判定 >0）',
    },
    {
      key: 'ai.modelTimeoutMs',
      owner: 'ai',
      type: 'string',
      defaultValue: '',
      envVar: 'AI_MODEL_TIMEOUT_MS',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'AI 模型请求超时（毫秒，原始字符串，调用方解析并回退默认）',
    },
    {
      key: 'chat.maxTaorTurns',
      owner: 'chat',
      type: 'string',
      defaultValue: '',
      envVar: 'MAX_TAOR_TURNS',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'TAOR 工具轮次上限（原始字符串，调用方 parseInt 并回退默认）',
    },
    {
      key: 'chat.maxToolTurns',
      owner: 'chat',
      type: 'string',
      defaultValue: '',
      envVar: 'MAX_TOOL_TURNS',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '工具轮次上限（MAX_TAOR_TURNS 的旧名回退，原始字符串）',
    },
    {
      key: 'tools.execTimeoutMs',
      owner: 'tools',
      type: 'string',
      defaultValue: '',
      envVar: 'TOOL_EXEC_TIMEOUT_MS',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '工具执行超时（毫秒，原始字符串，调用方 parseInt 并回退）',
    },
    {
      key: 'context.compaction.layerWindowTokens',
      owner: 'context-engine',
      type: 'string',
      defaultValue: '45000',
      envVar: 'REACT_LAYER_WINDOW_TOKENS',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '层式压缩窗口 token 上限（原始字符串，默认 45000）',
    },
    {
      key: 'office.cliBin',
      owner: 'office',
      type: 'string',
      defaultValue: '',
      envVar: 'OFFICECLI_BIN',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'OfficeCLI 可执行文件路径覆盖（空 = 自动探测）',
    },
    {
      key: 'office.installScriptSha256',
      owner: 'office',
      type: 'string',
      defaultValue: '',
      envVar: 'OFFICECLI_INSTALL_SCRIPT_SHA256',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'OfficeCLI 安装脚本固定 SHA-256（空 = 不固定）',
    },
    {
      key: 'auth.apiKey',
      owner: 'auth',
      type: 'string',
      defaultValue: '',
      envVar: 'Liri_API_KEY',
      hotReload: false,
      secret: true,
      precedence: DEFAULT_PRECEDENCE,
      description: 'Liri API Key（旧前缀 Liri_API_KEY；凭据，禁止进入快照）',
    },
    {
      key: 'runtime.debug',
      owner: 'runtime',
      type: 'string',
      defaultValue: '',
      envVar: 'Liri_DEBUG',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '调试开关（旧前缀 Liri_DEBUG；原始字符串）',
    },
    {
      key: 'runtime.model',
      owner: 'runtime',
      type: 'string',
      defaultValue: '',
      envVar: 'Liri_MODEL',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '模型覆盖（旧前缀 Liri_MODEL）',
    },
    {
      key: 'memory.disableAuto',
      owner: 'memory',
      type: 'string',
      defaultValue: '',
      envVar: 'Liri_DISABLE_AUTO_MEMORY',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '禁用自动记忆（旧前缀；=== true 判断）',
    },
    {
      key: 'memory.autoPath',
      owner: 'memory',
      type: 'string',
      defaultValue: '',
      envVar: 'Liri_AUTO_MEM_PATH',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '自动记忆路径覆盖（旧前缀）',
    },
    {
      key: 'monitoring.enableTelemetry',
      owner: 'monitoring',
      type: 'string',
      defaultValue: '',
      envVar: 'Liri_ENABLE_TELEMETRY',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '遥测开关（旧前缀；原始字符串）',
    },
    {
      key: 'monitoring.otelSamplingRate',
      owner: 'monitoring',
      type: 'string',
      defaultValue: '',
      envVar: 'Liri_OTEL_SAMPLING_RATE',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'OTEL 采样率（旧前缀；原始字符串，默认由调用方回退 1.0）',
    },
    {
      key: 'monitoring.otelFlushTimeoutMs',
      owner: 'monitoring',
      type: 'string',
      defaultValue: '',
      envVar: 'Liri_OTEL_FLUSH_TIMEOUT_MS',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'OTEL flush 超时（旧前缀；原始字符串，默认由调用方回退 5000）',
    },
    {
      key: 'auth.apiBaseUrl',
      owner: 'auth',
      type: 'string',
      defaultValue: '',
      envVar: 'Liri_API_BASE_URL',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'Liri API Base URL（旧前缀；空 = 调用方默认地址）',
    },
    {
      key: 'performance.profileStartup',
      owner: 'performance',
      type: 'string',
      defaultValue: '',
      envVar: 'Liri_PROFILE_STARTUP',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '启动详细分析开关（旧前缀；isEnvTruthy 判断）',
    },
    {
      key: 'performance.lazyLoadingEnabled',
      owner: 'performance',
      type: 'string',
      defaultValue: '',
      envVar: 'Liri_LAZY_LOADING_ENABLED',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '懒加载开关（旧前缀；isEnvTruthy 判断）',
    },
    {
      key: 'performance.slowOperationThresholdMs',
      owner: 'performance',
      type: 'string',
      defaultValue: '',
      envVar: 'Liri_SLOW_OPERATION_THRESHOLD_MS',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '慢操作阈值（旧前缀；原始字符串，默认由调用方回退 100）',
    },
    {
      key: 'security.enterpriseMcpConfig',
      owner: 'security',
      type: 'string',
      defaultValue: '',
      envVar: 'Liri_ENTERPRISE_MCP_CONFIG',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '企业级 MCP 配置开关（旧前缀；=== true 判断）',
    },
    {
      key: 'auth.oauthClientId',
      owner: 'auth',
      type: 'string',
      defaultValue: '',
      envVar: 'Liri_OAUTH_CLIENT_ID',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'OAuth Client ID（旧前缀）',
    },
    {
      key: 'auth.trustedDeviceToken',
      owner: 'auth',
      type: 'string',
      defaultValue: '',
      envVar: 'Liri_TRUSTED_DEVICE_TOKEN',
      hotReload: false,
      secret: true,
      precedence: DEFAULT_PRECEDENCE,
      description: '可信设备令牌（旧前缀；凭据，禁止进入快照）',
    },
    {
      key: 'plugins.dir',
      owner: 'plugins',
      type: 'string',
      defaultValue: '',
      envVar: 'Liri_PLUGINS_DIR',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '插件目录覆盖（旧前缀；空 = 调用方默认目录）',
    },
    {
      key: 'memory.remoteDir',
      owner: 'memory',
      type: 'string',
      defaultValue: '',
      envVar: 'Liri_REMOTE_MEMORY_DIR',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '远程记忆目录覆盖（旧前缀）',
    },
    {
      key: 'memory.extraGuidelines',
      owner: 'memory',
      type: 'string',
      defaultValue: '',
      envVar: 'Liri_MEMORY_EXTRA_GUIDELINES',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '额外记忆指南（旧前缀）',
    },
    {
      key: 'analytics.telemetryDisabled',
      owner: 'analytics',
      type: 'string',
      defaultValue: '',
      envVar: 'Liri_TELEMETRY_DISABLED',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '遥测禁用开关（旧前缀；=== true 判断）',
    },
    {
      key: 'runtime.version',
      owner: 'runtime',
      type: 'string',
      defaultValue: '',
      envVar: 'Liri_VERSION',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '应用版本号覆盖（旧前缀；空 = 调用方回退默认）',
    },
    {
      key: 'notification.channel',
      owner: 'service',
      type: 'string',
      defaultValue: '',
      envVar: 'Liri_NOTIFICATION_CHANNEL',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '通知通道（旧前缀；空 = 调用方默认通道）',
    },
    {
      key: 'ai.azureOpenai.apiKey',
      owner: 'ai',
      type: 'string',
      defaultValue: '',
      envVar: 'AZURE_OPENAI_API_KEY',
      hotReload: false,
      secret: true,
      precedence: DEFAULT_PRECEDENCE,
      description: 'Azure OpenAI API Key（凭据）',
    },
    {
      key: 'ai.azureOpenai.endpoint',
      owner: 'ai',
      type: 'string',
      defaultValue: '',
      envVar: 'AZURE_OPENAI_ENDPOINT',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'Azure OpenAI Endpoint',
    },
    {
      key: 'ai.bedrock.accessKeyId',
      owner: 'ai',
      type: 'string',
      defaultValue: '',
      envVar: 'AWS_ACCESS_KEY_ID',
      hotReload: false,
      secret: true,
      precedence: DEFAULT_PRECEDENCE,
      description: 'AWS Bedrock Access Key ID（凭据）',
    },
    {
      key: 'ai.bedrock.secretAccessKey',
      owner: 'ai',
      type: 'string',
      defaultValue: '',
      envVar: 'AWS_SECRET_ACCESS_KEY',
      hotReload: false,
      secret: true,
      precedence: DEFAULT_PRECEDENCE,
      description: 'AWS Bedrock Secret Access Key（凭据）',
    },
    {
      key: 'ai.bedrock.sessionToken',
      owner: 'ai',
      type: 'string',
      defaultValue: '',
      envVar: 'AWS_SESSION_TOKEN',
      hotReload: false,
      secret: true,
      precedence: DEFAULT_PRECEDENCE,
      description: 'AWS Bedrock Session Token（凭据）',
    },
    {
      key: 'ai.bedrock.region',
      owner: 'ai',
      type: 'string',
      defaultValue: '',
      envVar: 'AWS_REGION',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'AWS Bedrock Region',
    },
    {
      key: 'ai.google.apiKey',
      owner: 'ai',
      type: 'string',
      defaultValue: '',
      envVar: 'GOOGLE_API_KEY',
      hotReload: false,
      secret: true,
      precedence: DEFAULT_PRECEDENCE,
      description: 'Google Gemini API Key（凭据）',
    },
    {
      key: 'ai.vertex.projectId',
      owner: 'ai',
      type: 'string',
      defaultValue: '',
      envVar: 'GOOGLE_PROJECT_ID',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'Vertex AI Project ID',
    },
    {
      key: 'ai.vertex.region',
      owner: 'ai',
      type: 'string',
      defaultValue: '',
      envVar: 'GOOGLE_REGION',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'Vertex AI Region',
    },
    {
      key: 'ai.vertex.credentialsPath',
      owner: 'ai',
      type: 'string',
      defaultValue: '',
      envVar: 'GOOGLE_APPLICATION_CREDENTIALS',
      hotReload: false,
      secret: true,
      precedence: DEFAULT_PRECEDENCE,
      description: 'Google 应用凭据文件路径（敏感路径，不入快照）',
    },
    {
      key: 'hooks.githubToken',
      owner: 'hooks',
      type: 'string',
      defaultValue: '',
      envVar: 'GITHUB_TOKEN',
      hotReload: false,
      secret: true,
      precedence: DEFAULT_PRECEDENCE,
      description: 'GitHub Token（PR 状态等 hook 使用；凭据）',
    },
    {
      key: 'infrastructure.http.apiSecret',
      owner: 'infrastructure',
      type: 'string',
      defaultValue: '',
      envVar: 'LIRI_API_SECRET',
      hotReload: false,
      secret: true,
      precedence: DEFAULT_PRECEDENCE,
      description: '本地 HTTP 服务 API Secret（凭据）',
    },
    {
      key: 'channels.secretKey',
      owner: 'channels',
      type: 'string',
      defaultValue: '',
      envVar: 'CHANNEL_SECRET_KEY',
      hotReload: false,
      secret: true,
      precedence: DEFAULT_PRECEDENCE,
      description: '通道凭据加密密钥（凭据）',
    },
    {
      key: 'analytics.datadog.apiKey',
      owner: 'analytics',
      type: 'string',
      defaultValue: '',
      envVar: 'DD_API_KEY',
      hotReload: false,
      secret: true,
      precedence: DEFAULT_PRECEDENCE,
      description: 'Datadog API Key（凭据）',
    },
    {
      key: 'analytics.datadog.appKey',
      owner: 'analytics',
      type: 'string',
      defaultValue: '',
      envVar: 'DD_APP_KEY',
      hotReload: false,
      secret: true,
      precedence: DEFAULT_PRECEDENCE,
      description: 'Datadog App Key（凭据）',
    },
    {
      key: 'auth.enterpriseApiKey',
      owner: 'auth',
      type: 'string',
      defaultValue: '',
      envVar: 'LIRI_ENTERPRISE_API_KEY',
      hotReload: false,
      secret: true,
      precedence: DEFAULT_PRECEDENCE,
      description: '企业认证链 API Key（凭据）',
    },
    {
      key: 'oauth.encryptionKey',
      owner: 'oauth',
      type: 'string',
      defaultValue: '',
      envVar: 'OAUTH_ENCRYPTION_KEY',
      hotReload: false,
      secret: true,
      precedence: DEFAULT_PRECEDENCE,
      description: 'OAuth 持久化加密密钥（凭据）',
    },
    {
      key: 'auth.aiApiKey',
      owner: 'auth',
      type: 'string',
      defaultValue: '',
      envVar: 'LIRI_AI_API_KEY',
      hotReload: false,
      secret: true,
      precedence: DEFAULT_PRECEDENCE,
      description: 'Liri AI API Key（旧前缀；凭据）',
    },
    {
      key: 'permission.approvalBatch',
      owner: 'permission',
      type: 'string',
      defaultValue: '',
      envVar: 'PERMISSION_APPROVAL_BATCH',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '工具审批批量模式（原始字符串）',
    },
    {
      key: 'permission.sandboxDefault',
      owner: 'permission',
      type: 'string',
      defaultValue: 'standard',
      envVar: 'PERMISSION_SANDBOX_DEFAULT',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '沙箱默认权限位（默认 standard，调用方校验合法取值）',
    },
    {
      key: 'permission.unknownCommandTier',
      owner: 'permission',
      type: 'string',
      defaultValue: 'ask',
      envVar: 'PERMISSION_UNKNOWN_COMMAND_TIER',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '未知命令的默认风险档（默认 ask）',
    },
    {
      key: 'permission.compoundReadonlyAllow',
      owner: 'permission',
      type: 'string',
      defaultValue: '',
      envVar: 'PERMISSION_COMPOUND_READONLY_ALLOW',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '复合只读命令放行开关（原始字符串）',
    },
    {
      key: 'permission.readViaShellCorrection',
      owner: 'permission',
      type: 'string',
      defaultValue: '',
      envVar: 'PERMISSION_READ_VIA_SHELL_CORRECTION',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '经 shell 读取命令的修正开关（原始字符串）',
    },
    {
      key: 'permission.unknownCommandLog',
      owner: 'permission',
      type: 'string',
      defaultValue: '',
      envVar: 'PERMISSION_UNKNOWN_COMMAND_LOG',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '未知命令样本日志开关/路径（原始字符串）',
    },
    {
      key: 'permission.unknownCommandLogMaxBytes',
      owner: 'permission',
      type: 'string',
      defaultValue: '',
      envVar: 'PERMISSION_UNKNOWN_COMMAND_LOG_MAX_BYTES',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '未知命令样本日志上限字节（原始字符串，调用方解析）',
    },
    {
      key: 'permission.bypassDisabled',
      owner: 'permission',
      type: 'string',
      defaultValue: '',
      envVar: 'PERMISSION_BYPASS_DISABLED',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '禁用 bypass 模式（原始字符串）',
    },
    {
      key: 'permission.mode',
      owner: 'permission',
      type: 'string',
      defaultValue: '',
      envVar: 'PERMISSION_MODE',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '权限模式覆盖（原始字符串，调用方 trim/校验）',
    },
    {
      key: 'permission.inboxApprovalEnabled',
      owner: 'permission',
      type: 'string',
      defaultValue: '',
      envVar: 'PERMISSION_INBOX_APPROVAL_ENABLED',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '收件箱审批开关（原始字符串）',
    },
    {
      key: 'permission.defaultBehavior',
      owner: 'permission',
      type: 'string',
      defaultValue: 'allow',
      envVar: 'PERMISSION_DEFAULT_BEHAVIOR',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '默认权限行为（默认 allow，调用方校验合法取值）',
    },
    {
      key: 'permission.shadow',
      owner: 'permission',
      type: 'string',
      defaultValue: '',
      envVar: 'PERMISSION_SHADOW',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '权限影子模式开关（原始字符串）',
    },
    {
      key: 'permission.ruleHitStats',
      owner: 'permission',
      type: 'string',
      defaultValue: '',
      envVar: 'PERMISSION_RULE_HIT_STATS',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '规则命中统计开关（原始字符串）',
    },
    {
      key: 'pdca.autoReplan',
      owner: 'tasks',
      type: 'string',
      defaultValue: '',
      envVar: 'PDCA_AUTO_REPLAN',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'PDCA 自动重规划开关（原始字符串，=== true 判断）',
    },
    {
      key: 'pdca.autoResume',
      owner: 'tasks',
      type: 'string',
      defaultValue: '',
      envVar: 'PDCA_AUTO_RESUME',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'PDCA 自动续跑开关（原始字符串，=== true 判断）',
    },
    {
      key: 'pdca.autoResumeLimit',
      owner: 'tasks',
      type: 'string',
      defaultValue: '',
      envVar: 'PDCA_AUTO_RESUME_LIMIT',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'PDCA 自动续跑上限（原始字符串，调用方 Number）',
    },
    {
      key: 'pdca.budgetLimitTokens',
      owner: 'tasks',
      type: 'string',
      defaultValue: '',
      envVar: 'PDCA_BUDGET_LIMIT_TOKENS',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'PDCA 预算 token 上限（原始字符串，调用方 Number）',
    },
    {
      key: 'pdca.budgetPolicy',
      owner: 'tasks',
      type: 'string',
      defaultValue: '',
      envVar: 'PDCA_BUDGET_POLICY',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'PDCA 预算策略（原始字符串，=== warn 判断）',
    },
    {
      key: 'pdca.defectRepeatLimit',
      owner: 'tasks',
      type: 'string',
      defaultValue: '',
      envVar: 'PDCA_DEFECT_REPEAT_LIMIT',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'PDCA 缺陷重复上限（原始字符串，调用方 Number）',
    },
    {
      key: 'pdca.goalBlindReview',
      owner: 'tasks',
      type: 'string',
      defaultValue: '',
      envVar: 'PDCA_GOAL_BLIND_REVIEW',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'PDCA 目标盲审开关（原始字符串，=== true 判断）',
    },
    {
      key: 'pdca.goalEvaluate',
      owner: 'tasks',
      type: 'string',
      defaultValue: '',
      envVar: 'PDCA_GOAL_EVALUATE',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'PDCA 目标评估开关（原始字符串，!== false 判断）',
    },
    {
      key: 'pdca.goalEvaluateTimeoutMs',
      owner: 'tasks',
      type: 'string',
      defaultValue: '',
      envVar: 'PDCA_GOAL_EVALUATE_TIMEOUT_MS',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'PDCA 目标评估超时（原始字符串，调用方解析）',
    },
    {
      key: 'pdca.maxTurnsExtensionLimit',
      owner: 'tasks',
      type: 'string',
      defaultValue: '',
      envVar: 'PDCA_MAX_TURNS_EXTENSION_LIMIT',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'PDCA 轮次扩展上限（原始字符串，调用方 parseInt，默认 3）',
    },
    {
      key: 'pdca.pendingAcceptance',
      owner: 'tasks',
      type: 'string',
      defaultValue: '',
      envVar: 'PDCA_PENDING_ACCEPTANCE',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'PDCA 待验收开关（原始字符串，!== false 判断）',
    },
    {
      key: 'pdca.replanMaxRetries',
      owner: 'tasks',
      type: 'string',
      defaultValue: '',
      envVar: 'PDCA_REPLAN_MAX_RETRIES',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'PDCA 重规划最大重试（原始字符串，调用方 Number）',
    },
    {
      key: 'pdca.reviewGate',
      owner: 'tasks',
      type: 'string',
      defaultValue: '',
      envVar: 'PDCA_REVIEW_GATE',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'PDCA 评审门槛模式（原始字符串，空 = 调用方默认 default）',
    },
    {
      key: 'pdca.reviewMechanical',
      owner: 'tasks',
      type: 'string',
      defaultValue: '',
      envVar: 'PDCA_REVIEW_MECHANICAL',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'PDCA 机械评审开关（原始字符串，!== false 判断）',
    },
    {
      key: 'pdca.reviewPassThreshold',
      owner: 'tasks',
      type: 'string',
      defaultValue: '',
      envVar: 'PDCA_REVIEW_PASS_THRESHOLD',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'PDCA 评审通过阈值（原始字符串，调用方解析）',
    },
    {
      key: 'pdca.reviewVerifier',
      owner: 'tasks',
      type: 'string',
      defaultValue: '',
      envVar: 'PDCA_REVIEW_VERIFIER',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: 'PDCA 验证器评审开关（原始字符串，!== false 判断）',
    },
    {
      key: 'security.auditEnabled',
      owner: 'security',
      type: 'string',
      defaultValue: '',
      envVar: 'SECURITY_AUDIT_ENABLED',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '安全配置（env SECURITY_AUDIT_ENABLED；原始字符串，调用方解析/回退）',
    },
    {
      key: 'security.auditLogFile',
      owner: 'security',
      type: 'string',
      defaultValue: '',
      envVar: 'SECURITY_AUDIT_LOG_FILE',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '安全配置（env SECURITY_AUDIT_LOG_FILE；原始字符串，调用方解析/回退）',
    },
    {
      key: 'security.auditRetentionDays',
      owner: 'security',
      type: 'string',
      defaultValue: '',
      envVar: 'SECURITY_AUDIT_RETENTION_DAYS',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '安全配置（env SECURITY_AUDIT_RETENTION_DAYS；原始字符串，调用方解析/回退）',
    },
    {
      key: 'security.auditMaxLogSize',
      owner: 'security',
      type: 'string',
      defaultValue: '',
      envVar: 'SECURITY_AUDIT_MAX_LOG_SIZE',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '安全配置（env SECURITY_AUDIT_MAX_LOG_SIZE；原始字符串，调用方解析/回退）',
    },
    {
      key: 'security.auditVerbose',
      owner: 'security',
      type: 'string',
      defaultValue: '',
      envVar: 'SECURITY_AUDIT_VERBOSE',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '安全配置（env SECURITY_AUDIT_VERBOSE；原始字符串，调用方解析/回退）',
    },
    {
      key: 'security.inputValidationEnabled',
      owner: 'security',
      type: 'string',
      defaultValue: '',
      envVar: 'SECURITY_INPUT_VALIDATION_ENABLED',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '安全配置（env SECURITY_INPUT_VALIDATION_ENABLED；原始字符串，调用方解析/回退）',
    },
    {
      key: 'security.outputEncodingEnabled',
      owner: 'security',
      type: 'string',
      defaultValue: '',
      envVar: 'SECURITY_OUTPUT_ENCODING_ENABLED',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '安全配置（env SECURITY_OUTPUT_ENCODING_ENABLED；原始字符串，调用方解析/回退）',
    },
    {
      key: 'security.dangerousCommandCheck',
      owner: 'security',
      type: 'string',
      defaultValue: '',
      envVar: 'SECURITY_DANGEROUS_COMMAND_CHECK',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '安全配置（env SECURITY_DANGEROUS_COMMAND_CHECK；原始字符串，调用方解析/回退）',
    },
    {
      key: 'security.pathTraversalCheck',
      owner: 'security',
      type: 'string',
      defaultValue: '',
      envVar: 'SECURITY_PATH_TRAVERSAL_CHECK',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '安全配置（env SECURITY_PATH_TRAVERSAL_CHECK；原始字符串，调用方解析/回退）',
    },
    {
      key: 'security.xssProtectionEnabled',
      owner: 'security',
      type: 'string',
      defaultValue: '',
      envVar: 'SECURITY_XSS_PROTECTION_ENABLED',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '安全配置（env SECURITY_XSS_PROTECTION_ENABLED；原始字符串，调用方解析/回退）',
    },
    {
      key: 'security.unicodeSanitizationEnabled',
      owner: 'security',
      type: 'string',
      defaultValue: '',
      envVar: 'SECURITY_UNICODE_SANITIZATION_ENABLED',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '安全配置（env SECURITY_UNICODE_SANITIZATION_ENABLED；原始字符串，调用方解析/回退）',
    },
    {
      key: 'security.permissionEnforcement',
      owner: 'security',
      type: 'string',
      defaultValue: '',
      envVar: 'SECURITY_PERMISSION_ENFORCEMENT',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '安全配置（env SECURITY_PERMISSION_ENFORCEMENT；原始字符串，调用方解析/回退）',
    },
    {
      key: 'security.maxInputLength',
      owner: 'security',
      type: 'string',
      defaultValue: '',
      envVar: 'SECURITY_MAX_INPUT_LENGTH',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '安全配置（env SECURITY_MAX_INPUT_LENGTH；原始字符串，调用方解析/回退）',
    },
    {
      key: 'security.maxFilePathLength',
      owner: 'security',
      type: 'string',
      defaultValue: '',
      envVar: 'SECURITY_MAX_FILE_PATH_LENGTH',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '安全配置（env SECURITY_MAX_FILE_PATH_LENGTH；原始字符串，调用方解析/回退）',
    },
    {
      key: 'security.allowedProtocols',
      owner: 'security',
      type: 'string',
      defaultValue: '',
      envVar: 'SECURITY_ALLOWED_PROTOCOLS',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '安全配置（env SECURITY_ALLOWED_PROTOCOLS；原始字符串，调用方解析/回退）',
    },
    {
      key: 'security.logLevel',
      owner: 'security',
      type: 'string',
      defaultValue: '',
      envVar: 'SECURITY_LOG_LEVEL',
      hotReload: false,
      secret: false,
      precedence: DEFAULT_PRECEDENCE,
      description: '安全配置（env SECURITY_LOG_LEVEL；原始字符串，调用方解析/回退）',
    },
  ];

const DEFINITIONS_BY_KEY = new Map<string, RuntimeConfigKeyDefinition>(
  RUNTIME_CONFIG_DEFINITIONS.map((def) => [def.key, def])
);

const RUNTIME_CONFIG_TRUTHY_VALUES = new Set(['true', '1', 'yes', 'on']);
const RUNTIME_CONFIG_FALSY_VALUES = new Set(['false', '0', 'no', 'off']);

function invalidConfig(
  def: RuntimeConfigKeyDefinition,
  raw: string,
  detail: string
): AppError {
  return new AppError(
    `运行时配置无效 [${def.key}]（env ${def.envVar}）：${detail}`,
    ErrorCategory.VALIDATION,
    ErrorSeverity.HIGH,
    'CONFIG_INVALID',
    { key: def.key, envVar: def.envVar, raw, detail }
  );
}

function parseBoolean(def: RuntimeConfigKeyDefinition, raw: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (RUNTIME_CONFIG_TRUTHY_VALUES.has(normalized)) return true;
  if (RUNTIME_CONFIG_FALSY_VALUES.has(normalized)) return false;
  throw invalidConfig(def, raw, '布尔值仅接受 true/1/yes/on 或 false/0/no/off');
}

function parseNumber(def: RuntimeConfigKeyDefinition, raw: string): number {
  const trimmed = raw.trim();
  const parsed = Number(trimmed);
  if (trimmed === '' || !Number.isFinite(parsed)) {
    throw invalidConfig(def, raw, '不是合法数字');
  }
  if (def.integer && !Number.isInteger(parsed)) {
    throw invalidConfig(def, raw, '必须为整数');
  }
  if (def.min !== undefined && parsed < def.min) {
    throw invalidConfig(def, raw, `不得小于 ${def.min}`);
  }
  if (def.max !== undefined && parsed > def.max) {
    throw invalidConfig(def, raw, `不得大于 ${def.max}`);
  }
  return parsed;
}

function parseEnum(def: RuntimeConfigKeyDefinition, raw: string): string {
  const normalized = raw.trim();
  const mapped = def.envValueMap?.[normalized.toLowerCase()] ?? normalized;
  if (!def.enumValues || !def.enumValues.includes(mapped)) {
    throw invalidConfig(
      def,
      raw,
      `取值必须为 ${def.enumValues?.join(' | ') ?? '(未声明枚举)'} 之一`
    );
  }
  return mapped;
}

function parseValue(
  def: RuntimeConfigKeyDefinition,
  raw: string
): string | number | boolean {
  switch (def.type) {
    case 'string':
      return def.secret ? raw : raw.trim();
    case 'number':
      return parseNumber(def, raw);
    case 'boolean':
      return parseBoolean(def, raw);
    case 'enum':
      return parseEnum(def, raw);
  }
}

function resolveDefault(
  def: RuntimeConfigKeyDefinition
): string | number | boolean {
  switch (def.type) {
    case 'number':
      return parseNumber(def, String(def.defaultValue));
    case 'boolean':
      return def.defaultValue === true;
    case 'enum': {
      const value = String(def.defaultValue);
      if (!def.enumValues?.includes(value)) {
        throw invalidConfig(def, value, '默认值不在枚举范围内');
      }
      return value;
    }
    case 'string':
      return String(def.defaultValue);
  }
}

export interface RuntimeConfigReadOptions {
  /** 环境变量来源（默认 process.env） */
  env?: NodeJS.ProcessEnv;
  /** 显式运行时覆盖（最高优先级，通常仅测试/诊断注入） */
  overrides?: Readonly<Record<string, string>>;
}

/** 获取已登记定义（未登记 ⇒ undefined） */
export function getRuntimeConfigDefinition(
  key: string
): RuntimeConfigKeyDefinition | undefined {
  return DEFINITIONS_BY_KEY.get(key);
}

/** 列出全部已登记定义 */
export function listRuntimeConfigDefinitions(): readonly RuntimeConfigKeyDefinition[] {
  return RUNTIME_CONFIG_DEFINITIONS;
}

/**
 * 读取已登记运行时配置（唯一 accessor）。
 *
 * 优先级：`overrides > env > default`；未登记 key / 非法值一律抛错（fail-closed）。
 */
export function getRuntimeConfig<T = string | number | boolean>(
  key: string,
  options: RuntimeConfigReadOptions = {}
): T {
  const def = DEFINITIONS_BY_KEY.get(key);
  if (!def) {
    throw new AppError(
      `未登记的运行时配置 key：${key}`,
      ErrorCategory.VALIDATION,
      ErrorSeverity.HIGH,
      'CONFIG_KEY_UNREGISTERED',
      { key }
    );
  }

  const overrides = options.overrides;
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, key)) {
    const overrideRaw = overrides[key];
    if (overrideRaw === undefined) {
      return resolveDefault(def) as T;
    }
    return parseValue(def, String(overrideRaw)) as T;
  }

  const env = options.env ?? process.env;
  const raw = env[def.envVar];
  if (raw === undefined) {
    return resolveDefault(def) as T;
  }
  // 空/纯空白 env 视为未设置（与既往 `configManager.env(key,'')` 回退默认语义一致）
  if (raw.trim() === '') {
    if (def.type === 'enum' && def.envValueMap && '' in def.envValueMap) {
      return parseEnum(def, raw) as T;
    }
    return resolveDefault(def) as T;
  }
  return parseValue(def, raw) as T;
}

/** 运行时配置快照（诊断用；secret 值脱敏，不含原始凭据） */
export function getRuntimeConfigRegistrySnapshot(
  options: RuntimeConfigReadOptions = {}
): {
  generatedAt: number;
  values: Record<string, string | number | boolean>;
  definitions: readonly RuntimeConfigKeyDefinition[];
} {
  const values: Record<string, string | number | boolean> = {};
  for (const def of RUNTIME_CONFIG_DEFINITIONS) {
    const value = getRuntimeConfig(def.key, options);
    values[def.key] = def.secret ? '***' : value;
  }
  return {
    generatedAt: Date.now(),
    values,
    definitions: RUNTIME_CONFIG_DEFINITIONS,
  };
}

/** 测试辅助：判断某个 env 名是否已登记（门禁/诊断复用） */
export function isRegisteredRuntimeConfigEnvVar(envVar: string): boolean {
  return RUNTIME_CONFIG_DEFINITIONS.some((def) => def.envVar === envVar);
}
