/**
 * W4/T4：mail-calendar MCP 桥接降级契约（Server 实现已迁至 openliri/liri-office-mcp）。
 */
import { afterEach, describe, expect, it } from 'bun:test';

import { tryLoadMailCalendarMcpTools } from '../../src/tools/packs/mailCalendarMcpBridge';

const envKeys = [
  'LIRI_MAIL_CALENDAR_MCP_COMMAND',
  'LIRI_MAIL_CALENDAR_MCP_AUTOSTART',
  'LIRI_MAIL_CALENDAR_MCP_INPROCESS',
] as const;
const previous = new Map<string, string | undefined>();

afterEach(() => {
  for (const key of envKeys) {
    const value = previous.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  previous.clear();
});

describe('mail-calendar-mcp 桥接（W4/T4）', () => {
  it('未配置 env 时 MCP 桥接返回 null（由 pack 降级内置实现）', async () => {
    for (const key of envKeys) {
      previous.set(key, process.env[key]);
      delete process.env[key];
    }
    expect(await tryLoadMailCalendarMcpTools()).toBeNull();
  });
});
