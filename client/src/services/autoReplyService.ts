import { httpLegacy as http } from "./httpClient";
import { handleClientError } from "../utils/handleError";
import { ENDPOINTS } from "./endpoints";

/** 匹配模式（与后端 StoredPattern 一致） */
export interface AutoReplyPattern {
  type: "regexp" | "substring";
  value: string;
  flags?: string;
}

/** 自动回复规则（对应后端 ReplyRule） */
export interface AutoReplyRule {
  id: string;
  name: string;
  pattern: AutoReplyPattern;
  response: string;
  priority: number;
  channel?: string;
  enabled: boolean;
  cooldown?: number;
}

/** 规则入参（创建/更新） */
export interface AutoReplyRuleInput {
  name: string;
  pattern: AutoReplyPattern;
  response: string;
  priority: number;
  enabled?: boolean;
  channel?: string;
  cooldown?: number;
}

/** 跳过原因（与后端 PreChatSkipReason 一致） */
export type AutoReplySkipReason =
  | "ignored_sender"
  | "group"
  | "cooldown"
  | "rate_limit"
  | "no_match"
  | "error";

/** 最近的自动回复事件（M3；不含消息原文） */
export interface AutoReplyEvent {
  at: number;
  channel: string;
  /** sender 哈希（后端 sha256 前 12 位） */
  sender: string;
  outcome: "handled" | "skipped";
  reason?: AutoReplySkipReason;
  replyLength?: number;
}

/** 运行统计（引擎统计 + 渠道预处理统计） */
export interface AutoReplyStats {
  totalProcessed: number;
  matched: number;
  failed: number;
  ruleCount: number;
  /** M3：按原因累计的跳过数（钩子未初始化时后端给零值） */
  skip?: Record<AutoReplySkipReason, number>;
  /** M3：最近事件（后端保留最近 50 条） */
  recent?: AutoReplyEvent[];
}

/** 自动回复服务（S2：对应后端 /v1/auto-reply/rules） */
export const autoReplyService = {
  /** 列出规则 + 统计 */
  async listRules(): Promise<{
    rules: AutoReplyRule[];
    stats: AutoReplyStats;
  }> {
    try {
      return await http.get<{
        rules: AutoReplyRule[];
        stats: AutoReplyStats;
      }>(ENDPOINTS.autoReply.rules);
    } catch (e) {
      handleClientError(e, { module: "services:autoReply", action: "list" });
      throw e;
    }
  },

  /** 创建规则 */
  async createRule(rule: AutoReplyRuleInput): Promise<AutoReplyRule> {
    try {
      return await http.post<AutoReplyRule>(ENDPOINTS.autoReply.rules, rule);
    } catch (e) {
      handleClientError(e, { module: "services:autoReply", action: "create" });
      throw e;
    }
  },

  /** 更新规则 */
  async updateRule(
    ruleId: string,
    patch: Partial<AutoReplyRuleInput>,
  ): Promise<AutoReplyRule> {
    try {
      return await http.put<AutoReplyRule>(
        ENDPOINTS.autoReply.byId(ruleId),
        patch,
      );
    } catch (e) {
      handleClientError(e, { module: "services:autoReply", action: "update" });
      throw e;
    }
  },

  /** 删除规则 */
  async deleteRule(ruleId: string): Promise<void> {
    try {
      await http.delete(ENDPOINTS.autoReply.byId(ruleId));
    } catch (e) {
      handleClientError(e, { module: "services:autoReply", action: "delete" });
      throw e;
    }
  },
};
