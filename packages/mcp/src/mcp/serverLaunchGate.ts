/**
 * serverLaunchGate — MCP stdio server 启动的**指纹准入闸**（S5，2026-11-28）
 *
 * 背景：`client.ts` 直接 `new StdioClientTransport({ command, args, env })` —— `command`
 * 来自 MCP 配置（用户 / 市场安装 / 插件 manifest 均可写）⇒ 可执行文件启动**不经审批、
 * 不过沙箱**。本模块把「这台机器的用户是否显式同意启动这一份配置」落成**持久指纹登记表**，
 * 未登记 / 指纹变化 ⇒ 拒绝启动（fail-closed），并给出结构化原因 `mcp_server_not_approved`。
 *
 * 口径（用户裁定 2026-11-28，方案 Q-B「保守 + 无人值守默认拒绝」的落地形态）：
 * - 指纹 = `sha256({command, args, envKeys})` —— **只含 env 键名**，不含值（避免凭据落盘）；
 * - **用户显式添加/保存** MCP server（`EnhancedMCPConfigManager.addConfig`）即登记；
 * - 插件 manifest 注入的 server 不经该入口 ⇒ 未登记 ⇒ 拒绝（这正是要拦的面）；
 * - **升级迁移**：登记表文件不存在（首次运行 / 老版本升级）⇒ 视为已批准，
 *   并由 `seedMcpLaunchApprovalsIfMissing()` 把当前配置一次性写入，之后指纹变化即需重新批准；
 * - 登记表损坏 / 不可读 ⇒ **拒绝**（不猜"大概没变"），但不覆盖文件（避免丢批准记录）。
 *
 * 回滚：本闸为纯增量判定，回滚 = 撤销 `client.ts` 的调用点（CD06 独立提交）。
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { resolveDataDir } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('services:mcp:launchGate');

/** 登记表文件名（默认落在 `<data>/mcp/` 下） */
export const MCP_SERVER_LAUNCH_APPROVAL_FILE = 'server-launch-approvals.json';

/** 结构化拒绝原因码（供连接失败信息与审计消费，CS02：不靠文案判断） */
export const MCP_SERVER_NOT_APPROVED = 'mcp_server_not_approved';

/** 登记表结构版本（字段变化时递增） */
export const MCP_SERVER_LAUNCH_APPROVAL_SCHEMA_VERSION = 1;

/** 参与指纹的配置面（结构性；不依赖完整 `McpServerConfig`） */
export interface McpLaunchGateConfig {
  type?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

/** 单条批准记录 */
export interface McpServerLaunchApproval {
  /** 配置指纹（sha256 hex） */
  fingerprint: string;
  /** 审批时刻（ISO 8601） */
  approvedAt: string;
  /** 来源（`user-config` / `marketplace` / `migration`） */
  source: string;
}

interface McpServerLaunchApprovalStore {
  version: number;
  servers: Record<string, McpServerLaunchApproval>;
}

/** 判定结果（`approved=true` 时 `reason` 说明放行依据） */
export interface McpServerLaunchGateResult {
  approved: boolean;
  fingerprint: string;
  /** 未批准时的结构化原因（`approved=true` 时缺省） */
  reason?: typeof MCP_SERVER_NOT_APPROVED | string;
  /** 人读说明（仅排障 / 日志） */
  detail?: string;
}

/** 可注入的文件路径（单测用；缺省走 `<data>/mcp/server-launch-approvals.json`） */
export interface McpLaunchGateOptions {
  filePath?: string;
}

/** 默认登记表路径 */
export function resolveMcpLaunchApprovalFilePath(): string {
  return join(resolveDataDir(), 'mcp', MCP_SERVER_LAUNCH_APPROVAL_FILE);
}

/**
 * 计算一次 stdio 启动的**配置指纹**。
 *
 * 只取 `command` / `args` / `env` 的**键名**（排序后）—— env 值、超时、描述等字段变化
 * 不改变指纹；命令、参数顺序、注入的环境键集合变化则视为新配置。
 */
export function computeMcpServerLaunchFingerprint(
  config: McpLaunchGateConfig
): string {
  const payload = {
    command: config.command ?? '',
    args: Array.isArray(config.args) ? config.args : [],
    envKeys: Object.keys(config.env ?? {}).sort(),
  };
  return createHash('sha256')
    .update(`mcp-stdio|${JSON.stringify(payload)}`)
    .digest('hex');
}

type StoreReadResult =
  | { kind: 'missing' }
  | { kind: 'corrupt'; detail: string }
  | { kind: 'ok'; store: McpServerLaunchApprovalStore };

function emptyStore(): McpServerLaunchApprovalStore {
  return { version: MCP_SERVER_LAUNCH_APPROVAL_SCHEMA_VERSION, servers: {} };
}

function readStore(filePath: string): StoreReadResult {
  if (!existsSync(filePath)) return { kind: 'missing' };
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      typeof (parsed as { servers?: unknown }).servers !== 'object'
    ) {
      return { kind: 'corrupt', detail: '登记表结构不符合预期' };
    }
    const servers = (parsed as { servers: Record<string, unknown> }).servers;
    const normalized: Record<string, McpServerLaunchApproval> = {};
    for (const [name, raw] of Object.entries(servers ?? {})) {
      if (
        raw &&
        typeof raw === 'object' &&
        typeof (raw as { fingerprint?: unknown }).fingerprint === 'string'
      ) {
        const entry = raw as Partial<McpServerLaunchApproval>;
        normalized[name] = {
          fingerprint: entry.fingerprint as string,
          approvedAt:
            typeof entry.approvedAt === 'string' ? entry.approvedAt : '',
          source: typeof entry.source === 'string' ? entry.source : '',
        };
      }
    }
    return {
      kind: 'ok',
      store: {
        version: MCP_SERVER_LAUNCH_APPROVAL_SCHEMA_VERSION,
        servers: normalized,
      },
    };
  } catch (error) {
    return {
      kind: 'corrupt',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

/** 原子写登记表（同卷 tmp + rename；失败只告警，调用方按"未登记"处理） */
function writeStoreSync(
  filePath: string,
  store: McpServerLaunchApprovalStore
): boolean {
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, filePath);
    return true;
  } catch (error) {
    logger.warn('MCP 启动批准登记表写入失败（本次批准未持久化）', {
      filePath,
      error: String(error),
    });
    return false;
  }
}

/**
 * 判定一份 stdio 配置是否已获批准。
 *
 * - 登记表不存在 ⇒ 放行（升级迁移窗口；调用方应随后 `seedMcpLaunchApprovalsIfMissing()`）；
 * - 登记表损坏 ⇒ **拒绝**（fail-closed，不猜）；
 * - 无记录 / 指纹不一致 ⇒ 拒绝（`reason` 区分两类，`detail` 给人读）。
 */
export function checkMcpServerLaunchApproved(
  serverName: string,
  config: McpLaunchGateConfig,
  options: McpLaunchGateOptions = {}
): McpServerLaunchGateResult {
  const fingerprint = computeMcpServerLaunchFingerprint(config);
  const filePath = options.filePath ?? resolveMcpLaunchApprovalFilePath();
  const read = readStore(filePath);

  if (read.kind === 'missing') {
    return {
      approved: true,
      fingerprint,
      detail: '登记表不存在（升级迁移窗口）',
    };
  }
  if (read.kind === 'corrupt') {
    logger.warn('MCP 启动批准登记表不可读，按未批准处理（fail-closed）', {
      filePath,
      detail: read.detail,
    });
    return {
      approved: false,
      fingerprint,
      reason: MCP_SERVER_NOT_APPROVED,
      detail: `登记表不可读：${read.detail}`,
    };
  }

  const record = read.store.servers[serverName];
  if (!record) {
    return {
      approved: false,
      fingerprint,
      reason: MCP_SERVER_NOT_APPROVED,
      detail: `服务器 ${serverName} 未登记启动批准`,
    };
  }
  if (record.fingerprint !== fingerprint) {
    return {
      approved: false,
      fingerprint,
      reason: MCP_SERVER_NOT_APPROVED,
      detail: `服务器 ${serverName} 的启动配置已变化（命令/参数/环境键集合），需重新批准`,
    };
  }
  return { approved: true, fingerprint };
}

/**
 * 登记一份 stdio 配置为已批准（用户显式添加 / 保存 MCP server 时调用）。
 *
 * @param source 批准来源（`user-config` / `marketplace` / `migration`）
 * @returns 是否已持久化（写失败 ⇒ false，后续启动仍会被拒绝）
 */
export function approveMcpServerLaunch(
  serverName: string,
  config: McpLaunchGateConfig,
  source: string,
  options: McpLaunchGateOptions = {}
): boolean {
  if (config.type !== undefined && config.type !== 'stdio') return true;
  const filePath = options.filePath ?? resolveMcpLaunchApprovalFilePath();
  const read = readStore(filePath);
  // 登记表损坏 ⇒ 不覆盖（避免丢掉既有批准记录）；本次批准无法持久化，如实返回 false
  if (read.kind === 'corrupt') {
    logger.warn('MCP 启动批准登记表损坏，拒绝覆盖（本次批准未持久化）', {
      filePath,
      detail: read.detail,
    });
    return false;
  }
  const store = read.kind === 'ok' ? read.store : emptyStore();
  store.version = MCP_SERVER_LAUNCH_APPROVAL_SCHEMA_VERSION;
  store.servers[serverName] = {
    fingerprint: computeMcpServerLaunchFingerprint(config),
    approvedAt: new Date().toISOString(),
    source,
  };
  return writeStoreSync(filePath, store);
}

/**
 * 首次运行 / 老版本升级：登记表不存在 ⇒ 把**当前全部 stdio 配置**一次性登记为已批准
 *（`source='migration'`），避免升级后存量 MCP server 全部被拒。
 *
 * 登记表已存在 / 损坏 ⇒ 不做任何事（不覆盖、不猜）。
 *
 * @returns 是否存在迁移写入（true = 本次写入了登记表）
 */
export function seedMcpLaunchApprovalsIfMissing(
  configs: Record<string, McpLaunchGateConfig>,
  options: McpLaunchGateOptions = {}
): boolean {
  const filePath = options.filePath ?? resolveMcpLaunchApprovalFilePath();
  const read = readStore(filePath);
  if (read.kind !== 'missing') return false;

  const store = emptyStore();
  const approvedAt = new Date().toISOString();
  for (const [name, config] of Object.entries(configs)) {
    if (config.type !== undefined && config.type !== 'stdio') continue;
    store.servers[name] = {
      fingerprint: computeMcpServerLaunchFingerprint(config),
      approvedAt,
      source: 'migration',
    };
  }
  const written = writeStoreSync(filePath, store);
  if (written) {
    logger.info('MCP 启动批准登记表已按现有配置初始化（升级迁移）', {
      filePath,
      servers: Object.keys(store.servers),
    });
  }
  return written;
}
