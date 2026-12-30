/**
 * W4：mail-calendar-mcp 独立 stdio server 与 office-mail-calendar pack 的 MCP 优先桥接。
 */
import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';

import {
  MAIL_CALENDAR_MCP_PROMPTS,
  MAIL_CALENDAR_MCP_RESOURCES,
  buildMailCalendarPrompt,
  readMailCalendarResource,
} from '@openliri/mail-calendar-mcp/content';
import {
  executeMailCalendarTool,
  getMailCalendarMcpToolDefinitions,
  MAIL_CALENDAR_MCP_TOOL_NAMES,
  type MailCalendarAdapter,
} from '@openliri/mail-calendar-mcp/tools';
import { createMailCalendarMcpServer } from '@openliri/mail-calendar-mcp/server';
import { tryLoadMailCalendarMcpTools } from '../../src/tools/packs/mailCalendarMcpBridge';

function contentText(result: { content?: unknown }): string {
  const first = Array.isArray(result.content) ? result.content[0] : undefined;
  return first && typeof first === 'object' && 'text' in first
    ? String((first as { text?: unknown }).text ?? '')
    : '';
}

describe('mail-calendar-mcp server（W4）', () => {
  it('暴露 mail_send / calendar_* 工具，描述受预算约束；resources/prompts 可独立读取', () => {
    const defs = getMailCalendarMcpToolDefinitions();
    expect(defs.map((def) => def.name)).toEqual([
      ...MAIL_CALENDAR_MCP_TOOL_NAMES,
    ]);
    for (const def of defs) {
      expect(def.description?.length ?? 0).toBeLessThanOrEqual(800);
      expect(def.inputSchema.type).toBe('object');
    }
    expect(typeof createMailCalendarMcpServer).toBe('function');
    expect(MAIL_CALENDAR_MCP_RESOURCES.length).toBeGreaterThan(0);
    expect(MAIL_CALENDAR_MCP_PROMPTS.map((prompt) => prompt.name)).toEqual([
      'mail-triage',
      'calendar-plan',
    ]);
    for (const resource of MAIL_CALENDAR_MCP_RESOURCES) {
      expect(readMailCalendarResource(resource.uri)).toBeTruthy();
    }
    expect(
      buildMailCalendarPrompt('mail-triage', { folder: 'INBOX' })
    ).toContain('INBOX');
    expect(readMailCalendarResource('mail-calendar://missing')).toBeNull();
  });

  it('未配置 env 时 MCP 桥接返回 null（由 pack 降级内置实现）', async () => {
    const previousCommand = process.env['LIRI_MAIL_CALENDAR_MCP_COMMAND'];
    const previousAuto = process.env['LIRI_MAIL_CALENDAR_MCP_AUTOSTART'];
    delete process.env['LIRI_MAIL_CALENDAR_MCP_COMMAND'];
    delete process.env['LIRI_MAIL_CALENDAR_MCP_AUTOSTART'];
    try {
      expect(await tryLoadMailCalendarMcpTools()).toBeNull();
    } finally {
      if (previousCommand === undefined)
        delete process.env['LIRI_MAIL_CALENDAR_MCP_COMMAND'];
      else process.env['LIRI_MAIL_CALENDAR_MCP_COMMAND'] = previousCommand;
      if (previousAuto === undefined)
        delete process.env['LIRI_MAIL_CALENDAR_MCP_AUTOSTART'];
      else process.env['LIRI_MAIL_CALENDAR_MCP_AUTOSTART'] = previousAuto;
    }
  });

  it('未注入后端时返回结构化 env_unavailable，不伪造成功', async () => {
    const result = await executeMailCalendarTool(
      'mail_send',
      { to: 'a@example.com', subject: 'Hi', body: 'hello' },
      { workspaceRoot: '/tmp' }
    );
    expect(result.isError).toBe(true);
    const payload = JSON.parse(contentText(result)) as {
      failureKind?: string;
      retryable?: boolean;
    };
    expect(payload.failureKind).toBe('env_unavailable');
    expect(payload.retryable).toBe(false);
  });

  it('显式开启 in-process 开关时使用宿主本地邮件/日历适配器并通过 MCP 调用', async () => {
    const prevCommand = process.env['LIRI_MAIL_CALENDAR_MCP_COMMAND'];
    const prevAuto = process.env['LIRI_MAIL_CALENDAR_MCP_AUTOSTART'];
    const prevInProcess = process.env['LIRI_MAIL_CALENDAR_MCP_INPROCESS'];
    delete process.env['LIRI_MAIL_CALENDAR_MCP_COMMAND'];
    delete process.env['LIRI_MAIL_CALENDAR_MCP_AUTOSTART'];
    process.env['LIRI_MAIL_CALENDAR_MCP_INPROCESS'] = 'true';
    try {
      const loaded = await tryLoadMailCalendarMcpTools();
      expect(loaded).not.toBeNull();
      if (!loaded) return;
      expect(loaded.tools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining([
          'mail:send',
          'calendar:add',
          'calendar:list',
          'calendar:update',
          'calendar:delete',
        ])
      );
      const listTool = loaded.tools.find(
        (tool) => tool.name === 'calendar:list'
      );
      expect(listTool).toBeDefined();
      const result = await listTool!.execute({}, {
        abortController: new AbortController(),
      } as never);
      expect(result.success).not.toBe(false);
      await loaded.cleanup?.();
    } finally {
      if (prevCommand === undefined) {
        delete process.env['LIRI_MAIL_CALENDAR_MCP_COMMAND'];
      } else {
        process.env['LIRI_MAIL_CALENDAR_MCP_COMMAND'] = prevCommand;
      }
      if (prevAuto === undefined) {
        delete process.env['LIRI_MAIL_CALENDAR_MCP_AUTOSTART'];
      } else {
        process.env['LIRI_MAIL_CALENDAR_MCP_AUTOSTART'] = prevAuto;
      }
      if (prevInProcess === undefined) {
        delete process.env['LIRI_MAIL_CALENDAR_MCP_INPROCESS'];
      } else {
        process.env['LIRI_MAIL_CALENDAR_MCP_INPROCESS'] = prevInProcess;
      }
    }
  });

  it('拒绝越界附件路径；注入 adapter 后按统一契约返回结果', async () => {
    const calls: string[] = [];
    const adapter: MailCalendarAdapter = {
      sendMail: async (args) => {
        calls.push(`mail:${args.subject}`);
        return { messageId: 'm-1', accepted: ['a@example.com'] };
      },
      addEvent: async (event) => {
        calls.push(`cal:${event.summary}`);
        return { id: 'e-1' };
      },
      listEvents: async () => [],
      updateEvent: async () => true,
      deleteEvent: async () => true,
    };
    const escaped = await executeMailCalendarTool(
      'mail_send',
      {
        to: 'a@example.com',
        subject: 'Hi',
        body: 'hello',
        attachments: [join('..', 'secret.txt')],
      },
      { workspaceRoot: '/tmp/ws', adapter }
    );
    expect(escaped.isError).toBe(true);
    const escapePayload = JSON.parse(contentText(escaped)) as {
      failureKind?: string;
    };
    expect(escapePayload.failureKind).toBe('workspace_escape');

    const sent = await executeMailCalendarTool(
      'mail_send',
      { to: 'a@example.com', subject: 'Report', body: 'hello' },
      { workspaceRoot: '/tmp/ws', adapter }
    );
    expect(sent.isError).not.toBe(true);
    expect(contentText(sent)).toContain('m-1');

    const added = await executeMailCalendarTool(
      'calendar_add',
      {
        summary: 'Review',
        start: '2026-12-31T10:00:00Z',
        end: '2026-12-31T11:00:00Z',
      },
      { workspaceRoot: '/tmp/ws', adapter }
    );
    expect(contentText(added)).toContain('e-1');
    expect(calls).toEqual(['mail:Report', 'cal:Review']);
  });
});
