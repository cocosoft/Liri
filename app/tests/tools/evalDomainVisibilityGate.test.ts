// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * X2.1（2026-12-17）：评测领域工具**可见性门**回归
 * （`.trae/specs/eval-domain-tool-admission-20261217.md` §7.3）。
 *
 * 既有行为：动态 MCP 工具名（`${server}__${tool}`）不在默认披露白名单、也不在运行期登记表
 * ⇒ `isOutsideDefaultDisclosure` 会把它从 chat/default 面的模型可见集里裁掉。
 * 评测沙箱通过 `LIRI_EVAL_DOMAIN_TOOLS` 名单放行（与权限放行口同一份名单）；未设 env ⇒ 零行为。
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  filterToolsByTask,
  isOutsideDefaultDisclosure,
} from '../../src/tools/toolCategories';
import { EVAL_DOMAIN_TOOLS_ENV } from '@openliri/infra/permission/evalDomainAllowlist';
import { selectToolsForTurn } from '../../src/chat/orchestrator/streamMessageToolSelection.js';
import type { ToolDefinition } from '@modules/ai';

/** 仅构造 selectToolsForTurn 读取的字段（`function.name`） */
const def = (name: string): ToolDefinition =>
  ({ type: 'function', function: { name } }) as unknown as ToolDefinition;

const TOOL = 'evaldomain__update_order';
const OTHER = 'evaldomain__get_order';

let previous: string | undefined;
beforeEach(() => {
  previous = process.env[EVAL_DOMAIN_TOOLS_ENV];
  delete process.env[EVAL_DOMAIN_TOOLS_ENV];
});
afterEach(() => {
  if (previous === undefined) delete process.env[EVAL_DOMAIN_TOOLS_ENV];
  else process.env[EVAL_DOMAIN_TOOLS_ENV] = previous;
});

describe('X2.1 评测领域工具可见性门', () => {
  test('未设 env：动态 MCP 工具在 chat/default 仍被默认披露白名单裁掉（既有行为不变）', () => {
    expect(isOutsideDefaultDisclosure(TOOL, 'chat')).toBe(true);
    expect(
      filterToolsByTask([{ name: TOOL }], 'chat').map((t) => t.name)
    ).toEqual([]);
    expect(
      filterToolsByTask([{ name: TOOL }], undefined).map((t) => t.name)
    ).toEqual([]);
  });

  test('env 名单命中：chat/default 面保留该工具，名单外工具仍被裁', () => {
    process.env[EVAL_DOMAIN_TOOLS_ENV] = JSON.stringify([TOOL]);
    expect(isOutsideDefaultDisclosure(TOOL, 'chat')).toBe(false);
    expect(
      filterToolsByTask(
        [{ name: TOOL }, { name: OTHER }, { name: 'mcp_tool' }],
        'chat'
      ).map((t) => t.name)
    ).toEqual([TOOL, 'mcp_tool']);
    expect(
      filterToolsByTask([{ name: TOOL }], undefined).map((t) => t.name)
    ).toEqual([TOOL]);
  });

  test('名单未命中 / env 非法 / 撤掉 env ⇒ 不放行（fail-closed，解析缓存随 env 失效）', () => {
    process.env[EVAL_DOMAIN_TOOLS_ENV] = JSON.stringify([TOOL]);
    expect(isOutsideDefaultDisclosure(TOOL, 'chat')).toBe(false);
    process.env[EVAL_DOMAIN_TOOLS_ENV] = JSON.stringify([OTHER]);
    expect(isOutsideDefaultDisclosure(TOOL, 'chat')).toBe(true);
    process.env[EVAL_DOMAIN_TOOLS_ENV] = 'not-json';
    expect(isOutsideDefaultDisclosure(TOOL, 'chat')).toBe(true);
    delete process.env[EVAL_DOMAIN_TOOLS_ENV];
    expect(isOutsideDefaultDisclosure(TOOL, 'chat')).toBe(true);
  });

  test('模型实际可见面（selectToolsForTurn，default 面）：设 env 后工具进本轮工具集', () => {
    const run = () =>
      selectToolsForTurn({
        tools: [def(TOOL), def('file_read')],
        explicitTaskType: undefined,
        baseUrl: 'https://api.deepseek.com/v1',
        projectId: undefined,
        lastUserText: '你好',
        hasImages: false,
      });
    // 未设 env：动态 MCP 工具被裁（既有行为）
    expect(run().tools.map((t) => t.function?.name)).not.toContain(TOOL);
    // 设 env：工具进模型可见面（其余裁剪口径不变）
    process.env[EVAL_DOMAIN_TOOLS_ENV] = JSON.stringify([TOOL]);
    expect(run().tools.map((t) => t.function?.name)).toContain(TOOL);
    expect(run().tools.map((t) => t.function?.name)).toContain('file_read');
  });

  test('lean 工具面（#1820）：评测领域门保持生效，名单外工具仍不常驻', () => {
    const runLean = () =>
      selectToolsForTurn({
        tools: [def(TOOL), def(OTHER), def('file_read')],
        explicitTaskType: 'chat',
        baseUrl: 'https://api.deepseek.com/v1',
        lastUserText: '你好',
        hasImages: false,
        surface: 'lean',
      });
    expect(runLean().tools.map((t) => t.function?.name)).not.toContain(TOOL);
    process.env[EVAL_DOMAIN_TOOLS_ENV] = JSON.stringify([TOOL]);
    const names = runLean().tools.map((t) => t.function?.name);
    expect(names).toContain(TOOL);
    expect(names).not.toContain(OTHER);
    expect(names).toContain('file_read');
  });
});
