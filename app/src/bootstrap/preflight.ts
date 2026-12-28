// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 启动前检查与首次引导（preflight）
 *
 * 由 `main.ts` 外迁（大文件拆分 batch；见 `.trae/specs/file-size-debt-partition-plan.md`）：
 * 收拢四簇 —— ① `.env` 自举 ② 关键依赖完整性校验 ③ SOUL/USER → ConfigManager 迁移
 * ④ 首次运行引导（首次标记 + 重试计数）。
 *
 * ⚠️ **只搬不改**：代码逐字搬迁，logger module 名保持 `main`（与宿主一致）⇒ 日志输出不变。
 */

import { existsSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'fs';
import { join, dirname } from 'path';
import {
  resolveDataDir,
  resolveOnboardedFlagPath,
  resolveUserEnvPath,
  resolveBundledEnvPath,
  resolveEnvExamplePath,
} from '@openliri/infra/environment';
import { configManager } from '@openliri/infra/config';
import { setOfflineMode } from '../entrypoints/shared-state.js';
import { probeExternalModule } from '@openliri/infra/utils/externalDeps';
import { getLogger, getMonitoringService } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import {
  setConstantsEnvReader,
  setFrozenSnapshotUnfreezer,
} from '@openliri/infra/constants';
import { setDaemonMetricsSink } from '@openliri/infra/daemon/metricsSink';
import { setMainPermissionRuleSource } from '@openliri/infra/security/permissionRuleSource';
import { setNativeStructureCloserLoader } from '@openliri/infra/utils/structureCut';
import { setNativeBashParserLoader } from '@openliri/infra/security/bash/BashAST';
import { setNativeBashAnalyzerLoader } from '@openliri/infra/security/BashSecurityAnalyzer';
import { setAnalyticsPricingResolver } from '@openliri/infra/analytics/pricingSource';
import { setAttachmentIngestionPortLoader } from '@openliri/service/services/file/attachments';
import { setPromptCoreApiProvider } from '@openliri/service/services/prompt/PromptAssembler';
import { setMcpToolScopePortLoader } from '@openliri/service/mcp/MCPTool';
import {
  setVoiceSessionIntegrationProvider,
  setVoiceToolManagerProvider,
  type VoiceTranscriptManagerPort,
} from '@openliri/service/voice/runtimePorts';
import { setBridgeTaskRegistryLoader } from '@modules/bootstrap/moduleBridge/ModuleBridgeSetup';
import { setBridgePortProvider } from '@openliri/service/bridge/runtimePorts';
import { getCoreAPI } from '../runtime/api/CoreAPIImpl';
import { SessionManager } from '@modules/session/SessionManager';
import { getModelPricing } from '@openliri/infra/cost/ModelPricing';
import type { NativeLib } from '../../native';
import { RuleManager } from '@openliri/infra/permission';
// 2026-11-25：工具规则播种（仅启动期接线处执行，测试不触发）
import { applyToolRuleSeed } from '@openliri/infra/permission/ruleSeed';
import {
  setNativeJsAstLoader,
  type NativeJsAstModule,
} from '@openliri/tool-code';
import {
  setNativeReadFileLoader,
  type NativeReadFileBridge,
} from '@openliri/tool-workspace';
import { setSessionMessagesReader } from '@openliri/tool-session';
import { setDiscoveredConfigBackup } from '../runtime/diagnosticsState.js';

const logger = getLogger('main');

/** 最大首次引导重试次数 */
const MAX_ONBOARD_RETRIES = 3;

/** 已知的占位 API 密钥值（用户未替换的真实密钥） */
const PLACEHOLDER_API_KEYS = new Set([
  'your_deepseek_api_key_here',
  'sk-your-api-key',
  'your-api-key',
  'your_api_key_here',
  '',
]);

/**
 * 获取首次运行标记文件路径
 * 委托给 paths.ts 的集中管理函数
 */
function getOnboardedFlagPath(): string {
  return resolveOnboardedFlagPath();
}

/**
 * 获取 .env 文件路径 —— **写入目标**为用户级 `~/.pyapp/.env`
 *
 * 分发前置「写路径不落安装目录」：安装目录可能只读（`Program Files`），
 * 自举生成的密钥一律落用户目录；安装目录内的 `app/.env` 仅作只读兼容读取。
 */
function getEnvFilePath(): string {
  return resolveUserEnvPath();
}

/** 安装目录内的 `.env`（只读兼容：开发检出 / 便携包沿用旧位置） */
function getBundledEnvPath(): string {
  return resolveBundledEnvPath();
}

/**
 * 获取 .env.example 模板文件路径
 * 位于安装目录 app/.env.example（随包分发，只读）
 */
function getEnvExamplePath(): string {
  return resolveEnvExamplePath();
}

/**
 * 获取引导重试计数文件路径
 */
function getOnboardRetryFlagPath(): string {
  return join(resolveDataDir(), '.onboard_retry');
}

/**
 * 获取数据目录路径
 */
function getDataDir(): string {
  return resolveDataDir();
}

/**
 * P1 解环（2026-11-01）：把 `constants` 的两处外部能力接到 app 层。
 *
 * `constants` 曾直接依赖 `config`（env 读取）与 `memory`（动态 import 解冻快照），
 * 二者都在 infra 的同一 SCC 里 ⇒ 抽出为注入，`constants` 只剩同层内部引用。
 */
export function wireConstantsDeps(): void {
  setConstantsEnvReader((name) => configManager.env(name));
  setFrozenSnapshotUnfreezer(async () => {
    const { getFrozenSnapshotService } = await import('@openliri/infra/memory');
    getFrozenSnapshotService().unfreezeAll();
  });
}

/**
 * B5 解环（2026-11-01）：把 `daemon` 的指标上报接到 monitoring 服务。
 *
 * `daemon/ProcessManager.ts` 曾直接 `import { getMonitoringService } from '@openliri/infra/monitoring'`
 * ⇒ `daemon ↔ monitoring` 同处 infra 的强连通分量。解环后 daemon 只保留端口
 * （`daemon/metricsSink`），实现在此注入。取服务保持**延迟**（调用时才 getMonitoringService），
 * 未初始化时的抛错由端口吞掉 —— 与既有 try/catch 降级语义一致。
 */
export function wireDaemonDeps(): void {
  setDaemonMetricsSink((name, value) => {
    getMonitoringService().addMetric(name, value);
  });
}

/**
 * B7 解环（2026-11-01）：把 `security` 的「主权限规则来源」接到 `permission`。
 *
 * `security/PermissionManager.ts` 曾直接 `new RuleManager().loadRules()`，与 `permission → security`
 * 构成 infra 内最后的两元环。解环后 security 只保留端口（`security/permissionRuleSource`），
 * 实现在此注入。取规则保持**延迟**（首次判定时才新建 `RuleManager`），与历史"惰性同步"同口径。
 */
export function wireSecurityDeps(): void {
  setMainPermissionRuleSource(() => new RuleManager().loadRules());
  // 2026-11-25：**工具规则播种**（换机/重装后恢复"安全窄口"白名单）。
  // 只补缺失项、不覆盖用户规则、不复活手动删除的旧规则（版本标记在数据目录）。
  // 仅在本接线函数（生产启动）执行 ⇒ 测试里 `new PermissionManager()` 不会被播种污染。
  const seedManager = new RuleManager();
  applyToolRuleSeed({
    loadRules: () => seedManager.loadRules(),
    addRule: (rule) => seedManager.addRule(rule),
  });
  // P25：Bash 安全桥的原生实现也在此注入（security 已迁入 packages/infra，包内不得 require app 的原生绑定）
  wireSecurityNativeBridges();
}

/**
 * P6 解耦（2026-11-01）：把**原生结构闭合**能力接到 `utils`。
 *
 * `utils/structureCut` 曾直接 `require('../../native')`（app 根的原生绑定）。`utils` 迁入
 * `packages/infra` 后该相对路径会落到不存在的 `packages/infra/native`（能力静默消失），
 * 改成逃逸进 `app/` 又违反 infra 包边界（R6）⇒ 反转依赖：包内只留注入点，实现由 app 提供。
 * 原生不可用（未构建 / ABI 不匹配）⇒ 返回 `null`，`structureCut` 按既有口径降级到 P0。
 */
export function wireUtilsDeps(): void {
  // P30：service 包的注入端口也在此接线（避免 main.ts 增行；与 utils 同属启动期能力注入）
  wireServiceDeps();
  setNativeStructureCloserLoader(() => {
    try {
      const native = require('../../native') as NativeLib | null;
      if (!native || typeof native.closeStructure !== 'function') return null;
      return (code: string, lang: string) => native.closeStructure(code, lang);
    } catch {
      // @ignore-catch — 可选原生模块缺失时降级为 null（调用方有回退路径）
      return null;
    }
  });
  // 2026-11-23：CodeRunner 的 JS AST 深扫原生桥（随其迁入 packages/tool-code 后同口径注入；
  // 未构建/ABI 不匹配 ⇒ 返回 null，包内按既有口径降级并如实标注 scanStatus）
  setNativeJsAstLoader(() => {
    try {
      const native = require('../../native') as NativeJsAstModule | null;
      return native && typeof native.scanJsCalls === 'function' ? native : null;
    } catch {
      // @ignore-catch — 可选原生模块缺失时降级为 null（调用方有回退路径）
      return null;
    }
  });
  // 2026-12-09 工具层拆包扫尾（P2）：文件域工具迁入 tool-workspace 后，
  // 原生「按编码读文件」桥同口径反转依赖（包内只留注入点；未构建/ABI 不匹配 ⇒ null ⇒ 回退 JS）。
  setNativeReadFileLoader(() => {
    try {
      const native = require('../../native') as NativeReadFileBridge | null;
      return native && typeof native.readFileWithEncoding === 'function'
        ? native
        : null;
    } catch {
      // @ignore-catch — 可选原生模块缺失时降级为 null（调用方有回退路径）
      return null;
    }
  });
}

/**
 * P30 解耦（2026-11-02）：把 service 包的两处上层能力接到 app。
 *
 * ① `services/prompt/PromptAssembler` 原静态 `import { getCoreAPI }`（app `runtime`）；
 * ② `services/file/attachments` 原在方法内 `await import('../../knowledge/…')`（app `knowledge`）。
 * `services` 迁入 `packages/service` 后二者分别会「拉整个 app 源码进包程序」与「相对路径失效」
 * ⇒ 与 P6/P25 同口径反转依赖（包内只留端口）。② 保持**懒加载**：只有真正保存附件时才解析
 * 知识库实现，启动期零额外开销。
 */
function wireServiceDeps(): void {
  // 提示词组装：CoreAPI 端口（P30，原 `services/prompt` 静态 import app 的 runtime）
  setPromptCoreApiProvider(() => getCoreAPI());
  // 2026-12-09 工具层拆包扫尾（P3）：brief / save_conversation 迁入 tool-session 后，
  // 会话消息读取同口径反转依赖（包内只留 `setSessionMessagesReader` 注入点；
  // 未注入时工具 fail-closed 报错，不静默返回空数组）。
  setSessionMessagesReader(async (sessionId) =>
    getCoreAPI().getSessionMessages(sessionId)
  );
  // 附件自动摄取：知识库实现（P30，原 `services/file/attachments` 方法内动态 import app 的 knowledge）
  setAttachmentIngestionPortLoader(async () => {
    const { getDefaultIngestionService } =
      await import('@openliri/knowledge/ingestion/FileIngestionService');
    return {
      ingestFile: (path, meta) =>
        getDefaultIngestionService().ingestFile(path, 'attachment', meta),
    };
  });
  // MCP 会话级 scope（P32，原 `mcp/MCPTool` 动态 import app 的 tool/ToolScopeManager）
  setMcpToolScopePortLoader(async () => {
    const { toolScopeManager } = await import('@modules/tool/ToolScopeManager');
    return toolScopeManager;
  });
  // 语音工具桥接（P33，原 `voice/VoiceSession` 静态 import app 的 runtime 门面）
  setVoiceToolManagerProvider(() => getCoreAPI().getToolManager());
  // 语音会话侧上下文（P33/P1-09）：同时注入 SessionManager 与 TranscriptManager
  // TranscriptManager 来自当前 ChatManager 的 SessionGateway；未初始化时保持 null，
  // 由语音会话按既有语义跳过转写/token 回写（不静默伪造数据）。
  setVoiceSessionIntegrationProvider(() => {
    const manager = SessionManager.instance;
    let transcriptManager: VoiceTranscriptManagerPort | undefined;
    try {
      transcriptManager = getCoreAPI()
        .getChatManager()
        ?.getSessionGateway?.()
        ?.getTranscriptManager?.();
    } catch {
      // @ignore-catch — 可选 transcript 管理器获取失败时置空（非关键路径降级）
      transcriptManager = undefined;
    }
    if (!manager && !transcriptManager) return null;
    return { sessionManager: manager, transcriptManager };
  });
  // ACP 模块桥的任务注册表（P34，原 `bridge/ModuleBridgeSetup` 动态 import app 的 tasks/TaskRegistry）
  setBridgeTaskRegistryLoader(async () => {
    const { taskRegistry } = await import('../tasks/TaskRegistry');
    return taskRegistry;
  });
  // ACP 桥的 worktree 能力（P35，原 `bridge/BridgeMain` 静态 import app 的 runtime 门面）
  setBridgePortProvider(() => getCoreAPI().getBridgePort());
}

/**
 * P25 解耦（2026-11-01）：把**原生 Bash 安全桥**接到 `security`。
 *
 * `security/bash/BashAST` 与 `security/BashSecurityAnalyzer` 曾各自 `require('../../native')`；
 * `security` 迁入 `packages/infra` 后该相对路径落到不存在的 `packages/infra/native`（能力静默消失），
 * 改成逃逸进 `app/` 又违反 infra 包边界（R6）⇒ 与 P6 `wireUtilsDeps` 同口径反转依赖：包内只留注入点。
 * 原生不可用（未构建 / ABI 不匹配）⇒ 返回 `null`，两桥按既有口径降级到 TS 实现并如实自报降级。
 */
function wireSecurityNativeBridges(): void {
  type NativeBashBridge = {
    parseBashForSecurity?: (command: string) => object | null;
    analyzeBashCommand?: (command: string) => object | null;
  };
  const loadNative = (): NativeBashBridge | null => {
    try {
      return (require('../../native') as NativeBashBridge | null) ?? null;
    } catch {
      // @ignore-catch — 可选原生模块缺失时降级为 null（调用方有回退路径）
      return null;
    }
  };

  setNativeBashParserLoader(() => {
    const native = loadNative();
    if (!native || typeof native.parseBashForSecurity !== 'function')
      return null;
    return (command: string) => native.parseBashForSecurity!(command);
  });
  setNativeBashAnalyzerLoader(() => {
    const native = loadNative();
    if (!native || typeof native.analyzeBashCommand !== 'function') return null;
    return (command: string) => native.analyzeBashCommand!(command);
  });
}

/**
 * B8 解环（2026-11-01）：把**模型定价来源**接到 `analytics`。
 *
 * `analytics/CostAnalyticsTracker` 曾直接 `import { getModelPricing } from '@openliri/infra/cost/ModelPricing'`，
 * 而 `cost` 桶又反向再导出 analytics ⇒ 二者同处 R7 的 infra 内环。解环后 analytics 只保留端口
 * （`analytics/pricingSource`），实现在此注入；未注入时退回内核默认值（不静默产出错误报价）。
 */
export function wireAnalyticsDeps(): void {
  setAnalyticsPricingResolver((model) => getModelPricing(model));
}

/**
 * 配置备份可发现性探测（T1/1.5，2026-12-14）
 *
 * 只读：扫描 `<configDir>/backups/` 取最近一份普通备份的路径与时间，写入
 * `runtime/diagnosticsState.ts` 供诊断包读取（`collectDiagnostics().lastBackupPath`）。
 * 背景 —— 配置迁移失败时只 WARN「下次启动将重试」，用户无从自救；
 * 交互式下不打印（避免每次启动刷屏）。
 */
export function probeConfigBackupState(): void {
  setDiscoveredConfigBackup(configManager.getLatestBackupInfo());
}

/**
 * 校验 API 密钥是否有效（非占位符、非空）
 */
export function isValidApiKey(key: string | undefined | null): boolean {
  if (!key) return false;
  const trimmed = key.trim();
  if (trimmed.length < 8) return false; // 最短密钥长度
  if (PLACEHOLDER_API_KEYS.has(trimmed.toLowerCase())) return false;
  return true;
}

/**
 * 检查 AI 是否已配置
 */
async function isAIConfigured(): Promise<boolean> {
  try {
    // 数出同源：DB 是 API Key 的唯一事实来源，无数据时前端引导用户配置
    const { getProviderManager } =
      await import('../ai/providers/ProviderManager.js');
    const providerManager = getProviderManager();
    const dbProviders = await providerManager.listProviders({ isActive: true });
    if (dbProviders.some((p) => isValidApiKey(p.apiKey))) return true;

    // G1（2026-11-14）：本地模型服务免 Key —— `requiresAuth=false` 的 provider
    // 只要已注册真实模型即可用（Ollama / llama.cpp / LM Studio / LocalAI）。
    // 判定仍以 DB 为唯一来源，不做网络探测（启动路径不得加 TTFB）。
    const localProviderIds = dbProviders
      .filter((p) => !p.requiresAuth)
      .map((p) => p.id);
    if (localProviderIds.length === 0) return false;
    const { modelPricingService } =
      await import('../ai/models/ModelPricingService.js');
    await modelPricingService.initialize();
    const models = await modelPricingService.getAllPricing();
    return models.some((m) => localProviderIds.includes(m.providerId));
  } catch {
    // @ignore-catch — 定价服务探测失败时按无本地模型处理
    return false;
  }
}

/**
 * 确保 .env 文件存在
 *
 * 在 HTTP 服务启动前调用，避免服务因缺少环境变量而失败。
 * 从 .env.example 模板自动创建到**用户级** `~/.pyapp/.env`（安装目录可能只读）。
 * 安装目录内已有 `app/.env`（开发检出 / 便携包）时无需再生成模板。
 * 模板也不存在时静默跳过。
 */
export function ensureEnvFileExists(): void {
  const envFile = getEnvFilePath();
  const envExample = getEnvExamplePath();

  if (existsSync(envFile)) {
    return; // 已存在，无需创建
  }

  if (existsSync(getBundledEnvPath())) {
    return; // 安装目录已有 .env（只读兼容读取即可，不重复生成模板）
  }

  if (!existsSync(envExample)) {
    logger.warn('.env.example 模板文件不存在，无法自动创建 .env', {
      expectedPath: envExample,
    });
    return;
  }

  try {
    const exampleContent = readFileSync(envExample, 'utf-8');
    // 替换占位密钥为空，引导用户填写真实密钥
    const envContent = exampleContent.replace(
      /DEEPSEEK_API_KEY=.*/,
      '# 请将下方密钥替换为你的真实 DeepSeek API 密钥\n# 获取地址: https://platform.deepseek.com/api_keys\nDEEPSEEK_API_KEY='
    );
    // 父目录（~/.pyapp）可能尚未创建（ensureDataDirectories 晚于 preflight）
    mkdirSync(dirname(envFile), { recursive: true });
    writeFileSync(envFile, envContent, 'utf-8');
    logger.info('.env 文件已自动创建（来自 .env.example）', {
      envFile,
    });

    // 重新加载环境变量，使新创建的 .env 文件生效
    // 注意：这是增量加载，不覆盖已存在的环境变量（与 pyapp.ts 行为一致）
    try {
      const reloadedCount = reloadEnvFromFile(envFile);
      logger.info(`已从 .env 重新加载 ${reloadedCount} 个环境变量`);
    } catch (reloadErr) {
      logger.warn('重新加载 .env 失败（非致命）', {
        error: String(reloadErr),
      });
    }
  } catch (e) {
    logger.warn('自动创建 .env 文件失败', { error: String(e) });
  }
}

/**
 * 从指定 .env 文件重新加载环境变量
 * 仅设置尚未存在的变量（与 pyapp.ts 同语义，空值不参与）
 * @returns 成功加载的变量数量
 */
function reloadEnvFromFile(envPath: string): number {
  const content = readFileSync(envPath, 'utf-8');
  let count = 0;
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim();
    if (key && value && !(key in process.env)) {
      process.env[key] = value;
      count++;
    }
  }
  return count;
}

/**
 * 启动时关键依赖完整性校验
 *
 * 扫描关键依赖（sharp, pdfjs-dist, sqlite3），缺失时给出明确指引。
 * 非阻塞：校验失败不阻止启动，但会输出清晰的修复指引到 stderr。
 *
 * @returns 校验结果，包含是否全部通过和问题列表
 */
export async function checkCriticalDependencies(): Promise<{
  ok: boolean;
  issues: string[];
}> {
  const issues: string[] = [];

  // 1. 检查 .env 配置文件（用户级写入目标，或安装目录内的只读兼容文件）
  const envFile = getEnvFilePath();
  if (!existsSync(envFile) && !existsSync(getBundledEnvPath())) {
    issues.push(
      `缺少 .env 配置文件: ${envFile}\n` +
        `  修复: 复制 app/.env.example 为 ${envFile}，并填写必填的 API 密钥。`
    );
  }

  // 2. 检查 bun:sqlite（数据库核心依赖）
  try {
    require.resolve('bun:sqlite');
  } catch {
    // @ignore-catch — 缺少 bun:sqlite 时显式记录到问题列表
    issues.push(
      '缺少 bun:sqlite 模块（数据库核心依赖）。请确保使用 Bun 运行时启动应用。'
    );
  }

  // 3. 检查 sharp（图片处理，原生 C++ 模块，ABI 敏感）
  // 使用文件级探测（exe 同级 node_modules）：compile 模式下 Bun 的
  // require.resolve/createRequire.resolve 基于打包模块图解析，external 包必然失败
  if (!probeExternalModule('sharp')) {
    issues.push(
      '缺少 sharp 模块（图片处理依赖）。请确保 node_modules/sharp 已正确安装。\n' +
        '  修复: 在应用目录执行 bun install，确保 sharp 的原生二进制与当前系统兼容。'
    );
  }

  // 4. 检查 pdfjs-dist（PDF 解析依赖）
  if (
    !probeExternalModule('pdfjs-dist/legacy/build/pdf') &&
    !probeExternalModule('pdfjs-dist')
  ) {
    issues.push(
      '缺少 pdfjs-dist 模块（PDF 解析依赖）。请确保 node_modules/pdfjs-dist 已正确安装。\n' +
        '  修复: 在应用目录执行 bun install。'
    );
  }

  if (issues.length > 0) {
    const header = '\n' + '='.repeat(60) + '\n';
    const footer = '='.repeat(60) + '\n';
    console.error(
      header +
        '  [启动检查] 发现以下关键依赖问题:\n' +
        issues.map((i, idx) => `  ${idx + 1}. ${i}`).join('\n') +
        '\n' +
        footer
    );
  }

  return { ok: issues.length === 0, issues };
}

/**
 * Phase 2.2: 将 SOUL.md / USER.md 从文件系统迁移到 ConfigManager
 *
 * 仅在 ConfigManager 中无数据且文件系统有旧文件时执行迁移。
 * 迁移后将内容写入 ConfigManager，旧文件保留不删除（向后兼容）。
 */
export async function migrateSoulAndUserToConfigManager(
  configMgr: typeof configManager
): Promise<void> {
  try {
    const { resolveSoulPath, resolveUserProfilePath } =
      await import('@openliri/infra/environment');

    // 迁移 SOUL.md
    const soulConfig = configMgr.getConfigValue('settings.soul') as
      | { content?: string }
      | undefined;
    if (!soulConfig?.content) {
      const soulPath = resolveSoulPath();
      if (existsSync(soulPath)) {
        try {
          const content = readFileSync(soulPath, 'utf-8');
          if (content.trim()) {
            configMgr.setConfigValue('settings.soul', { content });
            logger.info('SOUL.md 已迁移到 ConfigManager');
          }
        } catch (err) {
          logger.warn('SOUL.md 迁移失败', { error: String(err) });
        }
      }
    }

    // 迁移 USER.md
    const userConfig = configMgr.getConfigValue('settings.user') as
      | { content?: string }
      | undefined;
    if (!userConfig?.content) {
      const userPath = resolveUserProfilePath();
      if (existsSync(userPath)) {
        try {
          const content = readFileSync(userPath, 'utf-8');
          if (content.trim()) {
            configMgr.setConfigValue('settings.user', { content });
            logger.info('USER.md 已迁移到 ConfigManager');
          }
        } catch (err) {
          logger.warn('USER.md 迁移失败', { error: String(err) });
        }
      }
    }
  } catch (err) {
    // 迁移非关键，失败不影响启动
    logger.warn('SOUL/USER 迁移到 ConfigManager 失败', {
      error: String(err),
    });
  }
}

/**
 * 跳过阻塞式引导时的提示口径（2026-11-20）
 *
 * 真机：`.onboarded` 标记缺失但配置**已就绪**（`GET /v1/config` 25 键、模型与任务分工齐全），
 * 每次启动仍打一条「**首次运行**…」warning（当天 43 条）⇒ 措辞与事实不符、误导排查。
 * 本函数只决定**措辞与级别**：配置已就绪 ⇒ `info`（仅缺标记，不影响运行）；否则维持 `warn`。
 */
export function resolveOnboardingSkipNotice(hasAiConfigured: boolean): {
  level: 'info' | 'warn';
  message: string;
} {
  if (hasAiConfigured) {
    return {
      level: 'info',
      message:
        '引导标记 .onboarded 缺失，但 AI 配置已就绪 ⇒ 跳过阻塞式引导（不影响运行；需要向导可执行 `/onboard`）',
    };
  }
  return {
    level: 'warn',
    message:
      '首次运行但当前不适合阻塞式引导（无 TTY 或 HTTP 已启动），已跳过；' +
      '请用 `/onboard` 命令或前端设置页完成配置',
  };
}

/**
 * 检查是否为首次运行（无配置的初始化）
 *
 * 通过检查 app/data/.onboarded 标记文件来判断。
 * 若文件不存在，自动触发引导流程。
 */
export async function checkFirstRunAndOnboard(): Promise<void> {
  const onboardedFlag = getOnboardedFlagPath();
  const onboardRetryFlag = getOnboardRetryFlagPath();
  const dataDir = getDataDir();

  if (existsSync(onboardedFlag)) {
    // 已有标记文件，检查 AI 状态
    if (await isAIConfigured()) {
      setOfflineMode(false);
    }
    return;
  }

  // 阻塞式引导只应发生在**纯 CLI 交互**场景：
  // ① 无 TTY（后台 / headless / 管道）—— 读 stdin 会永久挂起；
  // ② HTTP 服务已启动（桌面/前端接入）—— 此时前端设置页即可完成初始化，
  //    再在终端里等用户输入会让 `launch()` 尾部（含 `_appReady = true`）永不执行
  //    ⇒ 除 `/v1/health/report` 外的业务请求永久 503（前端表现为"连不上后端"）。
  // 两条都只记录提示并跳过；用户可稍后用 `/onboard` 或前端设置页完成。
  if (!process.stdin.isTTY || process.env['LIRI_HTTP_STARTED'] === '1') {
    // 2026-11-20：措辞/级别按"配置是否已就绪"分流（仅缺标记时不再谎报"首次运行"）
    const aiConfigured = await isAIConfigured();
    const notice = resolveOnboardingSkipNotice(aiConfigured);
    if (notice.level === 'info') logger.info(notice.message);
    else logger.warning(notice.message);
    // 跳过引导 ≠ 跳过 AI 状态判定：`isOfflineMode` 默认 true（shared-state），
    // 若此分支不判定，离线态会一直为 true ⇒ 下游 REPL 启动检查误报
    // "AI 对话功能不可用"（2026-11-14 真机实测：实际对话可用）。
    if (aiConfigured) {
      setOfflineMode(false);
    }
    return;
  }

  // 首次运行：.env 文件已在 ensureEnvFileExists() 中提前创建
  // 此处仅执行用户引导流程

  // 检查重试次数
  let retryCount = 0;
  if (existsSync(onboardRetryFlag)) {
    try {
      retryCount = parseInt(readFileSync(onboardRetryFlag, 'utf-8').trim(), 10);
    } catch {
      // @ignore-catch — 重试标记文件损坏时回落到 0
      retryCount = 0;
    }
  }

  console.log('');
  console.log('🎉 欢迎使用 Liri，准备配置向导...');
  console.log('');

  // 若 HTTP 服务已在运行，提示用户可通过浏览器完成初始化
  if (configManager.env('LIRI_HTTP_STARTED') === '1') {
    console.log('  💻 也可打开浏览器访问前端页面完成初始化配置。');
    console.log('');
  }

  if (retryCount >= MAX_ONBOARD_RETRIES) {
    console.log('  ⚠️ 引导已重试多次，跳过自动引导。');
    console.log('  您可以随时输入 /onboard 手动启动配置。');
    console.log('');
    if (!existsSync(dataDir)) {
      mkdirSync(dataDir, { recursive: true });
    }
    writeFileSync(onboardedFlag, Date.now().toString(), 'utf-8');
    if (existsSync(onboardRetryFlag)) {
      try {
        rmSync(onboardRetryFlag, { force: true });
      } catch (err) {
        handleError(err, { module: 'core:onboard', action: 'cleanRetryFlag' });
      } // @ignore-catch: 清理重试标志文件，失败不影响流程
    }
    return;
  }

  logger.info('检测到首次运行，启动初始化引导...');

  try {
    const { runOnboard } =
      await import('../commands/builtin/onboard/Onboard.js');

    const result = await runOnboard();

    if (result.length > 0) {
      logger.info(result.join('\n'));
    }

    if (!existsSync(dataDir)) {
      mkdirSync(dataDir, { recursive: true });
    }
    writeFileSync(onboardedFlag, Date.now().toString(), 'utf-8');

    // 清除重试计数
    if (existsSync(onboardRetryFlag)) {
      try {
        rmSync(onboardRetryFlag, { force: true });
      } catch (err) {
        handleError(err, { module: 'core:onboard', action: 'cleanRetryFlag' });
      } // @ignore-catch: 清理重试标志文件，失败不影响流程
    }

    if (await isAIConfigured()) {
      setOfflineMode(false);
      console.log('  ✅ AI 已配置，准备就绪！');
    } else {
      console.log('  💡 提示: AI 密钥未配置，将进入离线模式。');
      console.log('  您可以稍后通过 /onboard 或 /config 命令配置。');
    }

    logger.info('初始化引导完成');
  } catch (error) {
    // 增加重试计数
    retryCount++;
    try {
      if (!existsSync(dataDir)) {
        mkdirSync(dataDir, { recursive: true });
      }
      writeFileSync(onboardRetryFlag, String(retryCount), 'utf-8');
    } catch (err) {
      handleError(err, { module: 'core:onboard', action: 'writeRetryFlag' });
    } // @ignore-catch: 重试计数写入失败不影响主流程

    const errorMsg = error instanceof Error ? error.message : String(error);
    logger.warning('初始化引导失败，可使用 /onboard 命令手动启动', {
      error: errorMsg,
    });

    // 向控制台输出友好错误（用户能看到）
    console.log('  ⚠️ 自动引导遇到问题，跳过配置。');
    console.log('  您可以随时输入 /onboard 手动启动配置向导。');
    console.log('');
    console.log('  📖 快速开始:');
    console.log('  1. 获取 API 密钥: https://platform.deepseek.com/api_keys');
    console.log('  2. 输入 /onboard 启动配置向导');
    console.log('  3. 或输入 /help 查看可用命令');
    console.log('');

    // 创建标记文件防止每次启动都失败
    if (retryCount >= MAX_ONBOARD_RETRIES) {
      if (!existsSync(dataDir)) {
        mkdirSync(dataDir, { recursive: true });
      }
      writeFileSync(onboardedFlag, Date.now().toString(), 'utf-8');
    }
  }
}
