/**
 * 邮件发送工具 — 注册到 ToolManager，供 AI Agent 调用
 */

import type { Tool, ToolParam } from '@openliri/infra/utils/toolContract/Tool';
import type { ToolResult } from '@openliri/infra/utils/toolContract/ToolResult';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { getLogger } from '@openliri/kernel/loggerFacade.js';
const logger = getLogger('mail:send');

/** 工具参数定义 */
const SEND_PARAMS: ToolParam[] = [
  { name: 'to', type: 'string', description: '收件人邮箱地址', required: true },
  { name: 'subject', type: 'string', description: '邮件主题', required: true },
  {
    name: 'body',
    type: 'string',
    description: '邮件正文 (Markdown)',
    required: true,
  },
  {
    name: 'cc',
    type: 'string',
    description: '抄送（逗号分隔）',
    required: false,
  },
  {
    name: 'attachments',
    type: 'string',
    description: '附件路径（逗号分隔）',
    required: false,
  },
  {
    name: 'accountId',
    type: 'string',
    description: '发件账户（id 或邮箱地址；缺省使用第一个账户）',
    required: false,
  },
];

/** B3/B4：构造 EmailTool.send 入参（cc/附件/发件账户透传；缺省字段省略） */
export function buildMailSendArgs(input: Record<string, unknown>): {
  to: string[];
  subject: string;
  body: string;
  cc?: string[];
  htmlBody?: string;
  accountId?: string;
  attachments?: Array<{ path: string }>;
} {
  const splitList = (raw: unknown): string[] =>
    typeof raw === 'string'
      ? raw
          .split(',')
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
      : [];
  const ccList = splitList(input['cc']);
  const attachmentList = splitList(input['attachments']);
  const htmlBody =
    typeof input['htmlBody'] === 'string' && input['htmlBody'].trim()
      ? input['htmlBody']
      : undefined;
  const accountId =
    typeof input['accountId'] === 'string' && input['accountId'].trim()
      ? input['accountId'].trim()
      : undefined;
  return {
    to: splitList(input['to']),
    subject: typeof input['subject'] === 'string' ? input['subject'] : '',
    body: typeof input['body'] === 'string' ? input['body'] : '',
    ...(ccList.length > 0 ? { cc: ccList } : {}),
    ...(htmlBody ? { htmlBody } : {}),
    ...(accountId ? { accountId } : {}),
    ...(attachmentList.length > 0
      ? { attachments: attachmentList.map((path) => ({ path })) }
      : {}),
  };
}

export function createMailSendTool(): Tool {
  return {
    name: 'mail:send',
    description:
      'Send an email via SMTP. Requires email account to be configured first.',
    params: SEND_PARAMS,
    aliases: ['email_send', 'send_email'],
    searchTips: ['mail', 'send', 'email'],
    isEnabled: () => true,
    isReadOnly: () => false,
    isDestructive: () => false,
    isConcurrencySafe: () => true,

    async execute(
      input: Record<string, unknown>,
      _context: ToolUseContext
    ): Promise<ToolResult> {
      const startTime = Date.now();
      const args = buildMailSendArgs(input);
      const to = args.to.join(', ');
      const subject = args.subject;
      const body = args.body;

      if (!to || !subject || !body) {
        return {
          status: ToolExecutionStatus.FAILURE,
          error: 'to, subject, body are required',
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: '',
          metadata: {},
          executionId: `mail_send_${Date.now()}`,
          toolName: 'mail:send',
          timestamp: Date.now(),
        };
      }

      try {
        const { EmailTool } = await import('../../email/EmailTool');
        const emailTool = new EmailTool();
        const result = await emailTool.send(args);

        return {
          status: ToolExecutionStatus.SUCCESS,
          data: result,
          output: JSON.stringify(result),
          errorOutput: '',
          metadata: { to, subject, messageId: result.messageId },
          executionTime: Date.now() - startTime,
          executionId: `mail_send_${Date.now()}`,
          toolName: 'mail:send',
          timestamp: Date.now(),
          content: `邮件已发送: ${subject} → ${to}`,
        };
      } catch (error) {
        logger.warn('邮件发送失败', { error: String(error) });
        return {
          status: ToolExecutionStatus.FAILURE,
          error: error instanceof Error ? error.message : String(error),
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: String(error),
          metadata: {},
          executionId: `mail_send_${Date.now()}`,
          toolName: 'mail:send',
          timestamp: Date.now(),
        };
      }
    },

    getInfo() {
      return {
        name: 'mail:send',
        description: this.description,
        params: SEND_PARAMS,
        aliases: ['email_send', 'send_email'],
        searchTips: ['mail', 'send', 'email'],
        enabled: true,
        readOnly: false,
        destructive: false,
        concurrencySafe: true,
        deferred: false,
        alwaysLoad: false,
        interruptBehavior: 'block',
      };
    },
  };
}
