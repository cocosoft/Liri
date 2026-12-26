import { httpLegacy as http } from "./httpClient";
import { ENDPOINTS } from "./endpoints";
import i18n from "../i18n";

export interface AuditEventSummary {
  id: string;
  timestamp: string;
  decision: string;
  riskLevel: string;
  truncatedResult: string;
  behavior: string;
  /** PR-3c（2026-10-23）：事件来源（工具名 / CLI 参数） */
  command?: string;
  /** PR-3c：命中的规则（`approval:sandbox` / `approval:auto` / `approval:trust`） */
  matchedRules?: string[];
}

export interface SecurityStatus {
  /** 权限规则总数（A 体系 tool_rules.json） */
  totalRules: number;
  activePolicies: number;
  /** 审计事件总数 */
  auditEventCount: number;
  recentEvents: AuditEventSummary[];
  riskDistribution: Record<string, number>;
  decisionDistribution: Record<string, number>;
  denialStats?: {
    totalDenials: number;
    consecutiveDenials: number;
    averageDenialRate: number;
    suggestion?: string;
    topDeniedTools: Array<{ tool: string; count: number }>;
  };
  /** 2-4：近 7 日按日决策趋势（后端新字段，兼容缺失） */
  trend?: Array<{ date: string; counts: Record<string, number> }>;
  /** 2-4：越权拦截类别 Top（2-1 logSecurityBlock 事件） */
  topBlockKinds?: Array<{ kind: string; count: number }>;
}

export interface AuditLogQuery {
  decision?: string;
  limit?: number;
  sessionId?: string;
  riskLevel?: string;
}

export interface ApprovalAuditEvent {
  matchedRules?: string[];
  [key: string]: unknown;
}

export interface AuditLogEvent {
  timestamp: string;
  command: string;
  originalCommand: string;
  truncatedResult: string;
  sessionContext?: {
    sessionId?: string;
    taskDescription?: string;
    currentMode?: string;
  };
  matchedRules?: string[];
  behavior?: string;
  decision: string;
  userAction?: string;
  riskLevel: string;
  ruleCoverage?: string;
  commandClass?: string;
  [key: string]: unknown;
}

export interface AuditLogPageParams {
  search?: string;
  decision?: string;
  riskLevel?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

export interface AuditLogPage {
  events: AuditLogEvent[];
  total: number;
}

export const securityService = {
  async getDashboard(params?: {
    from?: string;
    to?: string;
  }): Promise<SecurityStatus> {
    const search = new URLSearchParams();
    if (params?.from) search.set("from", params.from);
    if (params?.to) search.set("to", params.to);
    const qs = search.toString();
    return http.get<SecurityStatus>(
      `${ENDPOINTS.security.dashboard}${qs ? `?${qs}` : ""}`,
    );
  },

  async getAuditLogs(
    params: AuditLogQuery = {},
  ): Promise<ApprovalAuditEvent[]> {
    const search = new URLSearchParams();
    if (params.decision) search.set("decision", params.decision);
    if (params.limit !== undefined) search.set("limit", String(params.limit));
    if (params.sessionId) search.set("sessionId", params.sessionId);
    if (params.riskLevel) search.set("riskLevel", params.riskLevel);
    const qs = search.toString();
    return http.get<ApprovalAuditEvent[]>(
      `${ENDPOINTS.security.auditLogs}${qs ? `?${qs}` : ""}`,
    );
  },

  async getAuditLogsPage(
    params: AuditLogPageParams = {},
  ): Promise<AuditLogPage> {
    const search = new URLSearchParams({ format: "page", order: "desc" });
    if (params.search) search.set("search", params.search);
    if (params.decision) search.set("decision", params.decision);
    if (params.riskLevel) search.set("riskLevel", params.riskLevel);
    if (params.from) search.set("from", params.from);
    if (params.to) search.set("to", params.to);
    if (params.limit !== undefined) search.set("limit", String(params.limit));
    if (params.offset !== undefined)
      search.set("offset", String(params.offset));
    const result = await http.get<AuditLogPage | AuditLogEvent[]>(
      `${ENDPOINTS.security.auditLogs}?${search.toString()}`,
    );
    // 兼容旧后端：忽略 format=page，直接返回审计事件数组
    if (Array.isArray(result)) {
      return { events: result, total: result.length };
    }
    if (!result || !Array.isArray(result.events)) {
      throw new Error(i18n.t("security.auditLoadFailed"));
    }
    return {
      events: result.events,
      total:
        typeof result.total === "number" ? result.total : result.events.length,
    };
  },
};
