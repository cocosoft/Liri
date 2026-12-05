// MIT License
// Copyright (c) 2026 190615273@qq.com
// MessageToEventMigrator.convertMessage 回归测试（2026-08-30）
// 覆盖 D1 无损 JSON 校验相关的 undefined 键修复：
//   1. user 顶层 replyToId → 事件 data 携带 replyToId
//   2. user metadata.replyToId（session-handlers 写前落盘存放位置）→ 事件 data 携带 replyToId
//   3. user 无 replyToId → 事件 data 不含 replyToId 键（undefined 键会触发 invalid-event → pendingRepair）
//   4. tool 无 parentMsgId（v0 数据）→ 事件 data 不含 messageId 键（同 D1 防护）
//   5. tool 有 parentMsgId → 事件 data 携带 messageId + schemaVersion

import { describe, expect, it } from 'bun:test';
import {
  MessageToEventMigrator,
  shouldMigrateMessages,
} from '@modules/session/storage/MessageToEventMigrator';
import { createMessageService } from '../../src/chat/services/MessageService';
import { MessageStatus } from '@modules/session/types/message/enums';
import type { Message } from '@modules/session/types/message';

// EventLogStorage 实例仅用于满足构造签名，convertMessage 不触达存储层
const stubStorage = {} as unknown as ConstructorParameters<
  typeof MessageToEventMigrator
>[0];

function convert(message: Partial<Message>) {
  const migrator = new MessageToEventMigrator(
    stubStorage,
    'session_test_migrator',
    'default'
  );
  return migrator.convertMessage(
    { id: 'm1', role: 'user', content: 'hi', ...message } as Message,
    1,
    1700000000000
  );
}

describe('MessageToEventMigrator.convertMessage replyToId 修复（D1 undefined 键）', () => {
  it('user 顶层 replyToId → 事件 data 携带 replyToId', () => {
    const { events } = convert({
      role: 'user',
      replyToId: 'parent-123',
    } as unknown as Partial<Message>);
    const userEvent = events.find((e) => e.type === 'user/message');
    expect(userEvent).toBeDefined();
    const data = userEvent!.data as Record<string, unknown>;
    expect(data.replyToId).toBe('parent-123');
  });

  it('user metadata.replyToId（session-handlers 写前落盘位置）→ 事件 data 携带 replyToId', () => {
    const { events } = convert({
      role: 'user',
      metadata: { replyToId: 'parent-456' },
    } as unknown as Partial<Message>);
    const userEvent = events.find((e) => e.type === 'user/message');
    const data = userEvent!.data as Record<string, unknown>;
    expect(data.replyToId).toBe('parent-456');
  });

  it('user 无 replyToId → 事件 data 不含 replyToId 键（防 undefined 键）', () => {
    const { events } = convert({ role: 'user' } as unknown as Partial<Message>);
    const userEvent = events.find((e) => e.type === 'user/message');
    const data = userEvent!.data as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(data, 'replyToId')).toBe(false);
  });

  it('tool 无 parentMsgId（v0 数据）→ 事件 data 不含 messageId 键', () => {
    const { events } = convert({
      role: 'tool',
      toolCallId: 'call_0',
      content: 'result',
    } as unknown as Partial<Message>);
    const toolEvent = events.find((e) => e.type === 'tool/result');
    expect(toolEvent).toBeDefined();
    const data = toolEvent!.data as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(data, 'messageId')).toBe(false);
    expect(toolEvent!.schemaVersion).toBeUndefined();
  });

  it('tool 有 parentMsgId → 事件 data 携带 messageId + schemaVersion', () => {
    const { events } = convert({
      role: 'tool',
      toolCallId: 'call_1',
      content: 'result',
      metadata: { parentMessageId: 'parent-789' },
    } as unknown as Partial<Message>);
    const toolEvent = events.find((e) => e.type === 'tool/result');
    const data = toolEvent!.data as Record<string, unknown>;
    expect(data.messageId).toBe('parent-789');
    expect(toolEvent!.schemaVersion).toBe(1);
  });
});

// T-13-a（2026-10-17）：工具失败状态位落盘 —— 误调用率口径依赖 `tool/result.isError`，
// 在此固定「构造处落位（status/metadata）+ 投影读取」两端行为。
describe('tool/result isError 状态位（T-13-a）', () => {
  const toolEventData = (events: Array<{ type: string; data: unknown }>) => {
    const ev = events.find((e) => e.type === 'tool/result');
    return ev!.data as Record<string, unknown>;
  };

  it('createToolResultMessage(error) → status=FAILED 且 metadata.isError=true', () => {
    const ms = createMessageService();
    const msg = ms.createToolResultMessage({
      toolCallId: 'call_err',
      result: 'partial',
      error: 'boom',
    } as never);
    expect(msg.status).toBe(MessageStatus.FAILED);
    expect((msg.metadata as Record<string, unknown>)?.isError).toBe(true);
  });

  it('createToolResultMessage(成功) → 不落失败位', () => {
    const ms = createMessageService();
    const msg = ms.createToolResultMessage({
      toolCallId: 'call_ok',
      result: 'ok',
    } as never);
    expect(msg.status).not.toBe(MessageStatus.FAILED);
    expect(
      (msg.metadata as Record<string, unknown> | undefined)?.isError
    ).toBeUndefined();
  });

  // §8（2026-12-01）：`not_found` 按 INV-EC-O2 是事实性回答（不置 isError），
  // 但归因必须落盘 —— 此前只在失败分支写 failureKind，事件层实测 0 条 not_found。
  it('投影：非失败的 failureKind（not_found）也要进 tool/result 事件', () => {
    const { events } = convert({
      role: 'tool',
      toolCallId: 'c_nf',
      content: 'not found',
      metadata: { failureKind: 'not_found' },
    } as unknown as Partial<Message>);
    const data = toolEventData(events);
    expect(data.isError).toBe(false);
    expect(data.failureKind).toBe('not_found');
  });

  it('createToolResultMessage(error) 保留调用方 metadata', () => {
    const ms = createMessageService();
    const msg = ms.createToolResultMessage(
      { toolCallId: 'call_err2', result: 'x', error: 'e' } as never,
      { sessionId: 's1', metadata: { parentMessageId: 'p1' } }
    );
    expect((msg.metadata as Record<string, unknown>)?.isError).toBe(true);
    expect((msg.metadata as Record<string, unknown>)?.parentMessageId).toBe(
      'p1'
    );
  });

  it('投影：status=FAILED → isError=true', () => {
    const { events } = convert({
      role: 'tool',
      toolCallId: 'c_failed',
      content: 'x',
      status: MessageStatus.FAILED,
    } as unknown as Partial<Message>);
    expect(toolEventData(events).isError).toBe(true);
  });

  it('投影：metadata.isError=true → isError=true', () => {
    const { events } = convert({
      role: 'tool',
      toolCallId: 'c_meta',
      content: 'x',
      metadata: { isError: true },
    } as unknown as Partial<Message>);
    expect(toolEventData(events).isError).toBe(true);
  });

  it('投影：成功结果 → isError=false', () => {
    const { events } = convert({
      role: 'tool',
      toolCallId: 'c_ok',
      content: 'ok',
    } as unknown as Partial<Message>);
    expect(toolEventData(events).isError).toBe(false);
  });
});

/**
 * P2-3（2026-10-27）：失败**分类**随 `tool/result` 落盘。
 *
 * 修复前：`failureKind` 只活在内存 `ToolResultEntry` 里 ⇒ 重启后无法回答
 * "这个调用为什么失败"（续跑短路 / 误调用率口径都依赖它）。
 */
describe('tool/result failureKind 落盘（P2-3）', () => {
  const dataOf = (events: Array<{ type: string; data: unknown }>) =>
    events.find((e) => e.type === 'tool/result')!.data as Record<
      string,
      unknown
    >;

  it('构造处：error + failureKind ⇒ 写进 metadata', () => {
    const ms = createMessageService();
    const msg = ms.createToolResultMessage({
      toolCallId: 'call_pd',
      result: '',
      error: 'Denied by rule',
      failureKind: 'permission_denied',
    } as never);
    expect((msg.metadata as Record<string, unknown>)?.failureKind).toBe(
      'permission_denied'
    );
  });

  // §8（2026-12-01）：`not_found` 按 INV-EC-O2 是事实性回答（不置 isError），
  // 但归因必须落盘 —— 旧口径「成功结果一律不写 failureKind」会让这类归因永久丢失
  // （实测全库 `"failureKind":"not_found"` 0 条）。
  it('构造处：非失败形态的 failureKind（not_found）也要落盘，但不置 isError', () => {
    const ms = createMessageService();
    const msg = ms.createToolResultMessage({
      toolCallId: 'call_nf',
      result: '搜索路径不存在: X',
      failureKind: 'not_found',
    } as never);
    const meta = msg.metadata as Record<string, unknown> | undefined;
    expect(meta?.failureKind).toBe('not_found');
    expect(meta?.isError).toBeUndefined();
  });

  it('投影：metadata.failureKind ⇒ 事件 data 携带', () => {
    const { events } = convert({
      role: 'tool',
      toolCallId: 'c_pd',
      content: 'x',
      metadata: { isError: true, failureKind: 'safety_blocked' },
    } as unknown as Partial<Message>);
    expect(dataOf(events).failureKind).toBe('safety_blocked');
  });

  it('投影：无分类 ⇒ 不写键（防 undefined 键被 D1 无损 JSON 校验拒绝）', () => {
    const { events } = convert({
      role: 'tool',
      toolCallId: 'c_none',
      content: 'x',
    } as unknown as Partial<Message>);
    expect(
      Object.prototype.hasOwnProperty.call(dataOf(events), 'failureKind')
    ).toBe(false);
  });

  it('投影：非法分类值被丢弃（不把任意字符串写进事件）', () => {
    const { events } = convert({
      role: 'tool',
      toolCallId: 'c_bad',
      content: 'x',
      metadata: { isError: true, failureKind: 'not-a-kind' },
    } as unknown as Partial<Message>);
    expect(
      Object.prototype.hasOwnProperty.call(dataOf(events), 'failureKind')
    ).toBe(false);
  });
});

/**
 * 2026-12-05：历史重放会把已序列化的 `tool_result` 再包一层（真机
 * `call_00_e4EPDdo1my6rp6ETQcEw1284`）。投影必须还原最内层正文，否则：
 * ① 事件 `result` 变成嵌套 JSON（回灌模型、浪费 token）；
 * ② `isError` 以 `[` 开头 ⇒ 失败被记成成功。
 */
describe('tool/result 嵌套包裹解包（2026-12-05）', () => {
  const dataOf = (events: Array<{ type: string; data: unknown }>) =>
    events.find((e) => e.type === 'tool/result')!.data as Record<
      string,
      unknown
    >;

  const wrap = (value: string, toolCallId: string) =>
    JSON.stringify([{ type: 'tool_result', value, toolCallId }]);

  it('单层包裹：还原正文并识别失败', () => {
    const { events } = convert({
      role: 'tool',
      toolCallId: 'c_wrap1',
      content: wrap('⚠️ 工具执行失败: 安全检查失败', 'c_wrap1'),
    } as unknown as Partial<Message>);
    const data = dataOf(events);
    expect(data.result).toBe('⚠️ 工具执行失败: 安全检查失败');
    expect(data.isError).toBe(true);
  });

  it('多层包裹：递归还原到最内层正文', () => {
    const inner = wrap('ok', 'c_wrap2');
    const outer = wrap(inner, 'c_wrap2');
    const { events } = convert({
      role: 'tool',
      toolCallId: 'c_wrap2',
      content: outer,
    } as unknown as Partial<Message>);
    const data = dataOf(events);
    expect(data.result).toBe('ok');
    expect(data.isError).toBe(false);
  });

  it('普通字符串不被改写', () => {
    const { events } = convert({
      role: 'tool',
      toolCallId: 'c_plain',
      content: '[not tool_result]',
    } as unknown as Partial<Message>);
    expect(dataOf(events).result).toBe('[not tool_result]');
  });
});

/**
 * 2026-12-05：`tool/result` 透传工具名，供诊断侧直接归因（无需回连 tool_call）。
 */
describe('tool/result toolName 透传（2026-12-05）', () => {
  const dataOf = (events: Array<{ type: string; data: unknown }>) =>
    events.find((e) => e.type === 'tool/result')!.data as Record<
      string,
      unknown
    >;

  it('metadata.toolName 有值 ⇒ 事件 data.toolName 携带', () => {
    const { events } = convert({
      role: 'tool',
      toolCallId: 'c_name',
      content: 'ok',
      metadata: { toolName: 'bash' },
    } as unknown as Partial<Message>);
    expect(dataOf(events).toolName).toBe('bash');
  });

  it('无 toolName ⇒ 不写键（防 undefined 键）', () => {
    const { events } = convert({
      role: 'tool',
      toolCallId: 'c_no_name',
      content: 'ok',
    } as unknown as Partial<Message>);
    expect(
      Object.prototype.hasOwnProperty.call(dataOf(events), 'toolName')
    ).toBe(false);
  });
});

/**
 * 2026-11-26：新会话的 `messages.jsonl` 是 0 字节空文件，旧判定「存在且无 events」为真
 * ⇒ 每个新会话都要走一遍迁移并打 2–3 条 `messages.jsonl 为空，跳过迁移` 的 warn。
 */
describe('shouldMigrateMessages：空文件不再进入迁移（告警噪声根因）', () => {
  const base = {
    messagesExists: true,
    messagesSize: 0,
    eventsExists: false,
    backupExists: false,
  };

  it('messages.jsonl 不存在 ⇒ 不迁移', () => {
    expect(shouldMigrateMessages({ ...base, messagesExists: false })).toBe(
      false
    );
  });

  it('0 字节空文件（新会话）+ 无 events ⇒ 不迁移（真机回归）', () => {
    expect(shouldMigrateMessages(base)).toBe(false);
    // 空文件即便存在半成品 events，也没有内容可迁
    expect(shouldMigrateMessages({ ...base, eventsExists: true })).toBe(false);
  });

  it('有内容 + 无 events ⇒ 迁移', () => {
    expect(shouldMigrateMessages({ ...base, messagesSize: 42 })).toBe(true);
  });

  it('有内容 + events 已存在 + 有备份（迁移成功标记）⇒ 不迁移', () => {
    expect(
      shouldMigrateMessages({
        ...base,
        messagesSize: 42,
        eventsExists: true,
        backupExists: true,
      })
    ).toBe(false);
  });

  it('有内容 + events 半成品 + 无备份 ⇒ 续迁（KB-MIG-REENTER）', () => {
    expect(
      shouldMigrateMessages({
        ...base,
        messagesSize: 42,
        eventsExists: true,
        backupExists: false,
      })
    ).toBe(true);
  });

  it('读不到文件大小（-1）⇒ 保守判需迁移（不静默跳过真实数据）', () => {
    expect(shouldMigrateMessages({ ...base, messagesSize: -1 })).toBe(true);
  });
});

/**
 * 非流式会话的 `assistant/tool_call` 事件丢 args（2026-11-27 修复）。
 *
 * 真机取证 `session_mwpqutxtdcef00c938`：TAOR 轮落盘的声明是内部扁平形状
 * `{id,name,arguments}`，而 `extractToolCallArgs` 只认 OpenAI 嵌套形 / `args` 别名
 * ⇒ 事件统一写成 `"args":{}`（`tool_call=12 / argsEmpty=12`），事件回放时工具参数空洞。
 */
describe('assistant/tool_call args 解码（扁平形状兼容）', () => {
  const toolCallEvents = (events: Array<{ type: string; data: unknown }>) =>
    events.filter((e) => e.type === 'assistant/tool_call');

  const argsOfFirst = (message: Partial<Message>): unknown => {
    const ev = toolCallEvents(convert(message).events)[0];
    expect(ev).toBeDefined();
    return (ev.data as Record<string, unknown>).args;
  };

  it('metadata.tool_calls 扁平形（arguments 为对象）→ args 原样落盘', () => {
    expect(
      argsOfFirst({
        role: 'assistant',
        content: '',
        metadata: {
          tool_calls: [
            {
              id: 'call_flat_obj',
              name: 'glob',
              arguments: { pattern: '*.ts', path: 'app/src/chat' },
            },
          ],
        },
      } as unknown as Partial<Message>)
    ).toEqual({ pattern: '*.ts', path: 'app/src/chat' });
  });

  it('metadata.tool_calls 扁平形（arguments 为 JSON 字符串）→ 解析为对象', () => {
    expect(
      argsOfFirst({
        role: 'assistant',
        content: '',
        metadata: {
          tool_calls: [
            { id: 'call_flat_str', name: 'bash', arguments: '{"cmd":"ls"}' },
          ],
        },
      } as unknown as Partial<Message>)
    ).toEqual({ cmd: 'ls' });
  });

  it('顶层 tool_calls 扁平形 → args 同样不丢（两位置口径一致）', () => {
    expect(
      argsOfFirst({
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'call_top_flat',
            name: 'todo_write',
            arguments: { action: 'write' },
          },
        ],
      } as unknown as Partial<Message>)
    ).toEqual({ action: 'write' });
  });

  it('OpenAI 嵌套形（function.arguments 为字符串）→ 保持既有解析（不回归）', () => {
    expect(
      argsOfFirst({
        role: 'assistant',
        content: '',
        metadata: {
          tool_calls: [
            {
              id: 'call_nested',
              type: 'function',
              function: { name: 'file_read', arguments: '{"path":"a.ts"}' },
            },
          ],
        },
      } as unknown as Partial<Message>)
    ).toEqual({ path: 'a.ts' });
  });

  it('空参数声明 → args 为空对象（不因缺字段抛错）', () => {
    expect(
      argsOfFirst({
        role: 'assistant',
        content: '',
        metadata: { tool_calls: [{ id: 'call_empty', name: 'noop' }] },
      } as unknown as Partial<Message>)
    ).toEqual({});
  });
});
