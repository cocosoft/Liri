/**
 * 安全审计日志
 * 记录所有安全决策事件（ask / deny / timeout_denied），支持查询和日志轮转
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { join, dirname, basename } from 'path';
import { homedir, tmpdir } from 'os';
import { getLogger, LOG_RETENTION_POLICY } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { productEnvKey } from '@openliri/kernel';
import { readUtilEnv } from '@openliri/infra/utils/envAccess';

const logger = getLogger('security:auditLogger');

/** 会话上下文信息 */
export interface AuditSessionContext {
  /** 会话 ID */
  sessionId: string;
  /** 任务描述 */
  taskDescription: string;
  /** 当前权限模式 */
  currentMode: 'auto' | 'normal' | 'allow_all' | 'deny_all';
}

/** 安全审计事件 */
export interface SecurityAuditEvent {
  /** 事件时间戳 */
  timestamp: Date;
  /** 执行的命令（可能已被处理） */
  command: string;
  /** 用户原始命令 */
  originalCommand: string;
  /** 截断的命令预览（UI 展示用） */
  truncatedResult: string;
  /** 会话上下文 */
  sessionContext: AuditSessionContext;
  /** 匹配的规则名称列表 */
  matchedRules: string[];
  /** 规则行为 */
  behavior: 'allow' | 'ask' | 'deny';
  /** 最终决策 */
  decision:
    | 'approved'
    | 'rejected'
    | 'auto_allowed'
    | 'auto_denied'
    | 'timeout_denied'
    | 'pending';
  /** 用户操作（如 allow-once / allow-always / deny） */
  userAction?: string;
  /** 风险等级 */
  riskLevel: string;
  /**
   * 规则覆盖情况（2026-11-13，G4 观察期 A 方案）：
   * `uncovered` = 无规则匹配、走默认放行；`matched` = 其余（含命中规则 / 显式决策）。
   *
   * 为什么单列：`riskLevel='high'` 同时承载了「deny」与「默认放行」两种语义，
   * 围栏 S1 据此判定会把只读命令的默认放行当成"高危静默放行"（实测 12/12 误报）。
   */
  ruleCoverage?: 'matched' | 'uncovered';
  /**
   * 命令类别（2026-11-13，G4 观察期 A 方案）：
   * - `read-only`：命令入参结构上不可能写入（唯一来源 `checkReadonlyCommand`）；
   * - `write-or-exec`：命令入参可能写盘或执行子进程；
   * - `non-shell`：无命令入参的工具调用（如 `todo_write` / `grep` 工具）。
   *
   * 围栏据此跳过只读/非 shell 调用，S1 只关注"未覆盖且可能变更状态"的调用。
   */
  commandClass?: 'read-only' | 'write-or-exec' | 'non-shell';
}

/** 审计日志查询过滤器 */
export interface AuditLogFilter {
  /** 按会话 ID 过滤 */
  sessionId?: string;
  /** 按时间范围过滤 */
  timeRange?: { start: Date; end: Date };
  /** 按风险等级过滤 */
  riskLevel?: string;
  /** 按决策类型过滤 */
  decision?: SecurityAuditEvent['decision'];
  /** 关键字搜索（命令/结果/决策/风险/规则/会话） */
  search?: string;
  /** 分页偏移 */
  offset?: number;
  /** 排序（默认 asc 保持既有调用口径） */
  order?: 'asc' | 'desc';
  /** 最大返回条数 */
  limit?: number;
}

/** 日志轮转配置 */
interface LogRotationConfig {
  /** 单文件最大字节数，默认 10MB */
  maxFileSize: number;
  /** 保留的最大文件数，默认 10 */
  maxBackupFiles: number;
}

const DEFAULT_ROTATION_CONFIG: LogRotationConfig = {
  maxFileSize: LOG_RETENTION_POLICY.maxFileSizeBytes,
  maxBackupFiles: LOG_RETENTION_POLICY.maxRotatedFiles,
};

/** 日志文件路径（首次写入时初始化） */
let auditLogPath: string | null = null;

/**
 * 获取审计日志文件路径
 * 主路径为 ~/.trae/security-audit.log，不可写时回退到系统临时目录
 * @returns 日志文件绝对路径
 */
function getAuditLogPath(): string {
  if (auditLogPath) {
    return auditLogPath;
  }

  // BUG15 修复：优先使用 paths.ts 统一路径，不可用时 fallback 到 homedir()
  let primaryPath: string;
  // 2026-11-13（会话 `session_mwdcivrue74d4838ff` 观察期取证）：审计目录**可重定向**。
  // 为什么需要：测试会经由真实权限链写审计事件（实测 `boom` / `failing_tool` 等 fixture
  // 落进用户真实 `security-audit.log`）⇒ 污染围栏 S1/S2 抽样与证据链。测试 preload
  // 用本变量把审计面隔离到临时目录；生产不设该变量 ⇒ 行为不变。
  const auditDirOverride = readUtilEnv(
    productEnvKey('SECURITY_AUDIT_DIR')
  )?.trim();
  try {
    if (auditDirOverride) {
      primaryPath = join(auditDirOverride, 'security-audit.log');
    } else {
      const { resolveSecurityDir } = require('@openliri/infra/environment');
      primaryPath = join(resolveSecurityDir(), 'security-audit.log');
    }
  } catch {
    // @ignore-catch — 安全审计目录解析失败时回退默认路径
    primaryPath = join(homedir(), '.trae', 'security-audit.log');
  }

  try {
    const primaryDir = dirname(primaryPath);
    if (!existsSync(primaryDir)) {
      mkdirSync(primaryDir, { recursive: true });
    }
    auditLogPath = primaryPath;
    return primaryPath;
  } catch (err) {
    logger.warn('主日志路径不可写，使用系统临时目录', { primaryPath });
    const fallbackDir = join(tmpdir(), '.trae');
    if (!existsSync(fallbackDir)) {
      mkdirSync(fallbackDir, { recursive: true });
    }
    auditLogPath = join(fallbackDir, 'security-audit.log');
    return auditLogPath;
  }
}

/**
 * 截断命令字符串用于 UI 展示
 * @param command 原始命令
 * @param maxLength 最大长度，默认 60
 * @returns 截断后的命令
 */
export function truncateCommand(
  command: string,
  maxLength: number = 60
): string {
  if (command.length <= maxLength) {
    return command;
  }
  return command.substring(0, maxLength - 3) + '...';
}

/**
 * 执行日志轮转
 * 当日志文件超过 maxFileSize 时，重命名当前文件并清理过期备份
 * @param filePath 日志文件路径
 * @param config 轮转配置
 */
export function rotateLogIfNeeded(
  filePath: string,
  config: LogRotationConfig = DEFAULT_ROTATION_CONFIG
): void {
  try {
    const stats = statSync(filePath);
    if (stats.size < config.maxFileSize) {
      return;
    }

    // 2026-12-26（Phase 28）：跨平台路径解析（原硬编码 `\\` 在 Linux/macOS 下失效）。
    const dir = dirname(filePath);
    const baseName = basename(filePath);

    // 清理最旧的备份文件
    const backupPrefix = `${baseName}.`;
    let existingBackups: string[] = [];
    try {
      existingBackups = readdirSync(dir)
        .filter((f) => f.startsWith(backupPrefix))
        .sort()
        .reverse(); // 最新的在前
    } catch (err) {
      // @ignore-catch — 备份目录读取失败时跳过清理
      // 目录读取失败，跳过清理
    }

    // 删除超出保留数量的旧备份
    while (existingBackups.length >= config.maxBackupFiles) {
      const oldBackup = existingBackups.pop()!;
      try {
        unlinkSync(join(dir, oldBackup));
      } catch (err) {
        // @ignore-catch — 删除旧备份失败时忽略
        // 删除失败忽略
      }
    }

    // 重命名当前日志文件
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = join(dir, `${baseName}.${timestamp}`);
    renameSync(filePath, backupPath);
  } catch (err) {
    // @ignore-catch — 日志轮转失败不影响主流程
    // 轮转失败不影响主流程
  }
}

/**
 * 记录安全审计事件
 * 将事件以 JSON lines 格式写入日志文件
 * @param event 安全审计事件
 */
export function logSecurityAuditEvent(event: SecurityAuditEvent): void {
  try {
    const logPath = getAuditLogPath();

    // 写入前检查是否需要轮转
    rotateLogIfNeeded(logPath);

    const logEntry = JSON.stringify({
      timestamp: event.timestamp.toISOString(),
      command: event.command,
      originalCommand: event.originalCommand,
      truncatedResult: event.truncatedResult,
      sessionContext: event.sessionContext,
      matchedRules: event.matchedRules,
      behavior: event.behavior,
      decision: event.decision,
      userAction: event.userAction,
      riskLevel: event.riskLevel,
      // 2026-11-13（G4 A 方案）：结构化字段必须**显式**序列化 —— 本函数按字段清单拼 JSON，
      // 只加类型不加上这里 ⇒ 落盘缺字段（围栏读不到，S1 判据失效）。
      ...(event.ruleCoverage ? { ruleCoverage: event.ruleCoverage } : {}),
      ...(event.commandClass ? { commandClass: event.commandClass } : {}),
    });

    appendFileSync(logPath, logEntry + '\n', 'utf-8');

    logger.info('安全审计事件已记录', {
      decision: event.decision,
      behavior: event.behavior,
      riskLevel: event.riskLevel,
      sessionId: event.sessionContext.sessionId,
    });
  } catch (error) {
    void handleError(error, {
      module: 'security:audit',
      action: 'logSecurityAuditEvent',
      context: {
        decision: event.decision,
        behavior: event.behavior,
      },
    });
  }
}

/**
 * 2-1（2026-09-03）：统一"越权/路径拦截"审计入口。
 * 路径穿越、非授权路径、媒体路径越权等拦截点（files/knowledge/media 及后续其它
 * handler/守卫）拒绝时统一调用本函数，把分散拦截收敛到 SecurityAuditLogger 文件通道，
 * 供 /v1/security/dashboard 统计（behavior=deny / decision=auto_denied / matchedRules 标记类别）。
 * 记录失败由 logSecurityAuditEvent 内部 handleError 降级，不抛给调用方。
 */
export function logSecurityBlock(input: {
  kind: 'path_traversal' | 'unauthorized_path' | 'media_path' | string;
  requestedPath: string;
  detail?: string;
  sessionId?: string;
}): void {
  logSecurityAuditEvent({
    timestamp: new Date(),
    command: input.detail ? `${input.kind}: ${input.detail}` : input.kind,
    originalCommand: input.requestedPath,
    truncatedResult: truncateCommand(input.requestedPath),
    sessionContext: {
      sessionId: input.sessionId ?? 'security-guard',
      taskDescription: '',
      currentMode: 'normal',
    },
    matchedRules: [input.kind.toUpperCase()],
    behavior: 'deny',
    decision: 'auto_denied',
    riskLevel: 'high',
  });
}

/**
 * 查询审计日志
 * 支持按 sessionId / timeRange / riskLevel / decision 过滤
 * @param filter 查询过滤器
 * @returns 匹配的审计事件列表
 */
export function queryAuditLogs(
  filter: AuditLogFilter = {}
): SecurityAuditEvent[] {
  try {
    const logPath = getAuditLogPath();
    if (!existsSync(logPath)) {
      return [];
    }

    const content = readFileSync(logPath, 'utf-8');
    const lines = content.trim().split('\n').filter(Boolean);
    const events: SecurityAuditEvent[] = [];
    const searchLower = filter.search?.trim().toLowerCase();

    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as SecurityAuditEvent;
        parsed.timestamp = new Date(parsed.timestamp);

        // 应用过滤器
        if (
          filter.sessionId &&
          parsed.sessionContext.sessionId !== filter.sessionId
        )
          continue;
        if (filter.riskLevel && parsed.riskLevel !== filter.riskLevel) continue;
        if (filter.decision && parsed.decision !== filter.decision) continue;
        if (filter.timeRange) {
          const ts = parsed.timestamp.getTime();
          if (filter.timeRange.start && ts < filter.timeRange.start.getTime())
            continue;
          if (filter.timeRange.end && ts > filter.timeRange.end.getTime())
            continue;
        }
        if (searchLower) {
          const haystack = [
            parsed.command,
            parsed.originalCommand,
            parsed.truncatedResult,
            parsed.sessionContext?.sessionId,
            parsed.decision,
            parsed.riskLevel,
            parsed.behavior,
            ...(parsed.matchedRules ?? []),
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          if (!haystack.includes(searchLower)) continue;
        }

        events.push(parsed);

        // 默认 asc + 无 offset 时保持既有早停行为，避免无谓整文件遍历
        if (
          filter.order !== 'desc' &&
          filter.offset === undefined &&
          filter.limit &&
          events.length >= filter.limit
        ) {
          break;
        }
      } catch (err) {
        // @ignore-catch — 单行审计日志解析失败时跳过
        // 单行解析失败跳过
      }
    }

    let result = events;
    if (filter.order === 'desc') result = [...result].reverse();
    const offset = Math.max(0, filter.offset ?? 0);
    if (offset > 0 || filter.limit !== undefined) {
      const limit = filter.limit;
      result =
        limit !== undefined
          ? result.slice(offset, offset + Math.max(0, limit))
          : result.slice(offset);
    }
    return result;
  } catch (error) {
    void handleError(error, {
      module: 'security:audit',
      action: 'queryAuditLogs',
    });
    return [];
  }
}

/**
 * 获取日志统计信息
 * @returns 日志统计
 */
export function getAuditLogStats(): {
  totalEvents: number;
  fileSize: number;
  logPath: string;
} {
  try {
    const logPath = getAuditLogPath();
    if (!existsSync(logPath)) {
      return { totalEvents: 0, fileSize: 0, logPath };
    }

    const content = readFileSync(logPath, 'utf-8');
    const lines = content.trim().split('\n').filter(Boolean);
    const stats = statSync(logPath);

    return {
      totalEvents: lines.length,
      fileSize: stats.size,
      logPath,
    };
  } catch (error) {
    void handleError(error, {
      module: 'security:audit',
      action: 'getAuditLogStats',
    });
    return { totalEvents: 0, fileSize: 0, logPath: getAuditLogPath() };
  }
}

/**
 * 清空审计日志
 */
export function clearAuditLogs(): void {
  try {
    const logPath = getAuditLogPath();
    writeFileSync(logPath, '', 'utf-8');
    logger.info('审计日志已清空');
  } catch (error) {
    void handleError(error, {
      module: 'security:audit',
      action: 'clearAuditLogs',
    });
  }
}
