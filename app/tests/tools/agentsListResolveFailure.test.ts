/**
 * agents_list 端口解析失败 fail-closed 回归（issue #813）。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { AgentsListTool } from '@openliri/tool-agent';
import {
  getToolAccessPort,
  registerToolAccessPort,
  type ToolAccessPort,
} from '@openliri/infra/utils/toolContract/toolAccessPort';

describe('agents_list 端口解析失败（issue #813）', () => {
  let original: ToolAccessPort;

  beforeEach(() => {
    original = getToolAccessPort();
  });

  afterEach(() => {
    registerToolAccessPort(original);
  });

  test('resolveAgentToolInstance 抛错 ⇒ env_unavailable 结构化失败而非异常', async () => {
    registerToolAccessPort({
      ...original,
      resolveAgentToolInstance: () => {
        throw new Error('tool manager not ready');
      },
    });
    const tool = new AgentsListTool();
    const result = await tool.execute({}, {} as never);
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('env_unavailable');
    expect(String(result.error)).toContain('agents_list');
  });

  test('resolveAgentToolInstance 返回 null ⇒ 既有 env_unavailable 路径不变', async () => {
    registerToolAccessPort({
      ...original,
      resolveAgentToolInstance: () => null,
    });
    const tool = new AgentsListTool();
    const result = await tool.execute({}, {} as never);
    expect(result.success).toBe(false);
    expect(result.failureKind).toBe('env_unavailable');
  });
});
