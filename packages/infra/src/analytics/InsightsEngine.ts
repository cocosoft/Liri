/**
 * 洞察引擎
 * 对标 Hermes agent/insights.py（InsightsEngine）
 *
 * 从对话历史中自动提取关键信息和元数据，无需 LLM 调用。
 * 采用纯规则匹配模式，轻量级、可嵌入任何 Agent 循环。
 */
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('InsightsEngine');

/**
 * 对话消息格式
 */
export interface ConversationMessage {
  role: 'user' | 'assistant' | 'tool' | 'system';
  content: string;
  timestamp?: number;
}

/**
 * 洞察提取结果
 * 对标 Hermes InsightsEngine 输出结构
 */
export interface InsightsResult {
  /** 关键事实列表 */
  keyFacts: string[];
  /** 做出的决策列表 */
  decisions: string[];
  /**
   * 后续行动项列表（2026-10-23：由 `Brief` / `BriefTool` 的私有正则上收，
   * 使「摘要提取」只有一套实现）
   */
  actionItems: string[];
  /** 待处理问题列表 */
  pendingQuestions: string[];
  /** 涉及的文件变更列表 */
  fileChanges: string[];
  /** 对话摘要 */
  summary: string;
  /** 提取时间 */
  extractedAt: number;
}

/**
 * 洞察引擎配置
 */
export interface InsightsEngineConfig {
  /** 提取关键事实的正则模式 */
  factPatterns?: RegExp[];
  /** 提取决策的正则模式 */
  decisionPatterns?: RegExp[];
  /** 提取行动项的正则模式（2026-10-23 从 Brief 上收） */
  actionPatterns?: RegExp[];
  /** 文件变更模式 */
  fileChangePatterns?: RegExp[];
  /** 摘要最大长度 */
  maxSummaryLength?: number;
}

const DEFAULT_FACT_PATTERNS: RegExp[] = [
  /确认[：:]\s*(.+)/g,
  /发现[：:]\s*(.+)/g,
  /定位[：:]\s*(.+)/g,
  /错误原因[：:]\s*(.+)/g,
  /根本原因[：:]\s*(.+)/g,
  /结论[：:]\s*(.+)/g,
  // 2026-10-23：从 `Brief` 命令上收（原先只在 Brief 内部生效）
  /(?:讨论|讨论了|讨论关于)\s+(.+?)(?:[。.!?\n]|$)/gi,
  /(?:问题|问题是|存在问题)\s*[:：]?\s*([^。.!?\n]+)/gi,
  /(?:需求|需求是|需要)\s*[:：]?\s*([^。.!?\n]+)/gi,
  /(?:目标|目标是)\s*[:：]?\s*([^。.!?\n]+)/gi,
];

const DEFAULT_DECISION_PATTERNS: RegExp[] = [
  /决定[：:]\s*(.+)/g,
  /采用[：:]\s*(.+)/g,
  /选择[：:]\s*(.+)/g,
  /使用\s*(\S+)\s*(?:方案|方法|方式|模式)/g,
  /迁移[：:到]\s*(.+)/g,
  /替换[：:为]\s*(.+)/g,
  // 2026-10-23：从 `Brief` 命令上收
  /(?:决定是|确定)\s*[:：]?\s*([^。.!?\n]+)/gi,
  /(?:同意|同意了)\s*([^。.!?\n]+)/gi,
];

/**
 * 行动项模式（2026-10-23：从 `Brief` / `BriefTool` 上收，二者此后共用本实现）
 */
const DEFAULT_ACTION_PATTERNS: RegExp[] = [
  /(?:需要|要|应该)\s*(?:做|完成|实现|处理|修改|添加)\s*([^。.!?\n]+)/gi,
  /(?:下一步|下一步是)\s*[:：]?\s*([^。.!?\n]+)/gi,
  /(?:待办|todo|TODO)\s*[:：]?\s*([^。.!?\n]+)/gi,
  /(?:任务|任务是)\s*[:：]?\s*([^。.!?\n]+)/gi,
];

const DEFAULT_FILE_CHANGE_PATTERNS: RegExp[] = [
  /(?:修改|编辑|更新|创建|新增|删除|移除|重命名|移动|拷贝)\s+`?([^\s`，,。]+)`?/g,
  /file\s+(?:write|edit|read|delete|create)\s+["']?([^\s"']+)["']?/gi,
  /(?:修改|编辑|创建|删除)了?\s*["']?([^\s"'，,。]+\.\w+)["']?/g,
];

/**
 * 洞察引擎
 * 从对话消息列表中提取结构化的关键信息
 */
export class InsightsEngine {
  private config: InsightsEngineConfig;

  constructor(config: InsightsEngineConfig = {}) {
    this.config = config;
  }

  /**
   * 从消息列表中提取洞察
   * @param messages 对话历史消息
   * @returns 结构化的洞察结果
   */
  extract(messages: ConversationMessage[]): InsightsResult {
    // #2726：只对 user/assistant 的最终正文提取洞察（不含 tool 输出/代码块/Markdown 表格/引用），
    // 并做噪声过滤，避免把表格头、源码行、半句话当成关键事实/待决问题
    const visibleMessages = messages
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({ ...m, content: this.sanitizeContent(m.content ?? '') }));
    const allText = this.concatMessages(visibleMessages);
    const assistantOnly = this.concatMessages(
      visibleMessages.filter((m) => m.role === 'assistant')
    );

    const factPatterns = this.config.factPatterns ?? DEFAULT_FACT_PATTERNS;
    const decisionPatterns =
      this.config.decisionPatterns ?? DEFAULT_DECISION_PATTERNS;
    const actionPatterns =
      this.config.actionPatterns ?? DEFAULT_ACTION_PATTERNS;
    const fileChangePatterns =
      this.config.fileChangePatterns ?? DEFAULT_FILE_CHANGE_PATTERNS;

    return {
      keyFacts: this.extractWithPatterns(allText, factPatterns),
      decisions: this.extractWithPatterns(assistantOnly, decisionPatterns),
      actionItems: this.extractWithPatterns(allText, actionPatterns),
      pendingQuestions: this.extractPendingQuestions(allText),
      fileChanges: this.extractWithPatterns(allText, fileChangePatterns),
      summary: this.generateSummary(allText),
      extractedAt: Date.now(),
    };
  }

  /**
   * 提取待处理问题
   * 匹配问句模式
   */
  /** #2726：清理正文中的代码块、Markdown 表格/引用与源码行片段 */
  private sanitizeContent(content: string): string {
    return content
      .replace(/```[\s\S]*?```/g, '\n')
      .replace(/`[^`\n]*`/g, ' ')
      .split(/\r?\n/)
      .filter((line) => {
        const t = line.trim();
        if (!t) return false;
        if (/^\|.*\|$/.test(t)) return false;
        if (/^\|?[\s:|-]+\|/.test(t)) return false;
        if (/^\||\|\s*$/.test(t)) return false;
        if (/^[（(]?\s*共\s*\d+\s*条/.test(t)) return false;
        if (t.startsWith('>')) return false;
        if (/\.\w{1,5}:\d+:/.test(t)) return false;
        if (/^[\w./-]+:\d+\s/.test(t)) return false;
        if ((t.startsWith('{') || t.startsWith('[')) && /":/.test(t)) {
          return false;
        }
        return true;
      })
      .join('\n');
  }

  /** #2726：判定候选是否为 Markdown 表格/代码/源码行/半截噪声 */
  private isNoiseInsightEntry(entry: string): boolean {
    const t = entry.trim();
    if (t.length < 4 || t.length > 200) return true;
    if (/^[|\-:\s]+$/.test(t)) return true;
    if (
      t.startsWith('|') ||
      t.endsWith('|') ||
      t.startsWith('>') ||
      t.startsWith('```')
    ) {
      return true;
    }
    if (/\.\w{1,5}:\d+:/.test(t)) return true;
    if (/^[\w./-]+:\d+\s/.test(t)) return true;
    if ((t.startsWith('{') || t.startsWith('[')) && /":/.test(t)) return true;
    if (/[|]{2,}/.test(t) || /^\s*\|\s*$/.test(t)) return true;
    if (/^[，。；：、,.!?！？]/.test(t) || /[，,、]$/.test(t)) return true;
    if (/^[（(]?\s*共\s*\d+\s*条/.test(t)) return true;
    // Markdown 残片 / 半截句子：不成对引号、未闭合格式、列表/表格残片
    const openCurly = (t.match(/“/g) ?? []).length;
    const closeCurly = (t.match(/”/g) ?? []).length;
    if (openCurly !== closeCurly) return true;
    if (((t.match(/"/g) ?? []).length & 1) === 1) return true;
    if (
      /^(?:\*\*|`|#{1,6}\s)/.test(t) ||
      /\*\*建议\*\*\s*[:：]\s*\.{0,3}$/.test(t)
    ) {
      return true;
    }
    if (/^继续\s*\//.test(t) && /”/.test(t)) return true;
    if (/^[^\s，。；：]{1,6}——/.test(t)) return true;
    return false;
  }

  private extractPendingQuestions(text: string): string[] {
    const patterns = [
      /[需要还需还应].*?[？?]/g,
      /下一步.*?[？?]/g,
      /是否.*?[？?]/g,
      /(?:what|how|where|when|why)\s+\w+.*?\?/gi,
    ];

    const resultSet = new Set<string>();
    for (const pattern of patterns) {
      const matches = text.matchAll(pattern);
      for (const match of matches) {
        const q = match[0].trim().replace(/\s+/g, ' ');
        if (!this.isNoiseInsightEntry(q) && q.length > 3) {
          resultSet.add(q);
        }
      }
    }

    return Array.from(resultSet).slice(0, 10);
  }

  /**
   * 使用多个正则提取匹配内容
   * 去重并清理结果
   */
  private extractWithPatterns(text: string, patterns: RegExp[]): string[] {
    const resultSet = new Set<string>();

    for (const pattern of patterns) {
      const matches = text.matchAll(pattern);
      for (const match of matches) {
        const captured = match[1] || match[0];
        const cleaned = captured.trim().replace(/\s+/g, ' ');
        // #2726：过滤表格/代码/源码行/过短过长片段
        if (cleaned.length > 1 && !this.isNoiseInsightEntry(cleaned)) {
          resultSet.add(cleaned);
        }
      }
    }

    return Array.from(resultSet).slice(0, 20);
  }

  /**
   * 生成对话摘要
   * 取首尾关键句，标注中间省略
   */
  private generateSummary(text: string): string {
    const maxLen = this.config.maxSummaryLength ?? 500;
    const sentences = text
      .split(/[。！？!?\n]/)
      .map((s) => s.trim().replace(/\s+/g, ' '))
      .filter((s) => s.length > 5 && !this.isNoiseInsightEntry(s));

    if (sentences.length === 0) {
      return text.slice(0, maxLen);
    }

    // 保留开头关键句 + 末句；超过上限时仅作字符截断，不生成「N 句省略」原始标记。
    const selected = sentences.slice(0, 3);
    const last = sentences[sentences.length - 1];
    if (sentences.length > 3 && last && !selected.includes(last)) {
      selected.push(last);
    }
    const summary = selected.join('；');
    return summary.length <= maxLen
      ? summary
      : summary.slice(0, maxLen - 1) + '…';
  }

  /**
   * 连接消息文本：先过滤行级噪声（代码/表格/源码），避免提取规则命中片段。
   */
  private concatMessages(messages: ConversationMessage[]): string {
    return messages
      .map((m) => this.sanitizeContent(m.content))
      .filter(Boolean)
      .join('\n');
  }
}

export const insightsEngine = new InsightsEngine();
