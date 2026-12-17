// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * X2.1（2026-12-17）：评测领域工具**放行口**回归锁
 * （方案 `.trae/specs/eval-domain-tool-admission-20261217.md` §5 的 1–5 条验收）。
 *
 * 口径：只由**进程 env** 开启，只放**名单内的非命令类工具**；未设/非法 ⇒ 行为与今天逐字不变。
 */

import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { PermissionChecker } from '@openliri/infra/permission/PermissionChecker';
import { RuleManager } from '@openliri/infra/permission/RuleManager';
import {
  EVAL_DOMAIN_TOOLS_ENV,
  parseEvalDomainToolAllowlist,
} from '@openliri/infra/permission/evalDomainAllowlist';

/** 评测侧 MCP 工具的真实注册名形态（`<server>__<tool>`） */
const domainTool = { name: 'evaldomain__update_order', riskClass: undefined };
const otherDomainTool = {
  name: 'evaldomain__cancel_order',
  riskClass: undefined,
};
const shellLike = { name: 'bash', riskClass: 'shell' as const };
const userTool = { name: 'mcp__github__create_issue', riskClass: undefined };

function makeChecker(): PermissionChecker {
  return new PermissionChecker(new RuleManager());
}

async function decide(tool: unknown) {
  return makeChecker().checkPermission(
    tool as never,
    {} as never,
    {
      sessionId: 'sess-x21',
      toolName: (tool as { name: string }).name,
      input: {},
    } as never
  );
}

let previous: string | undefined;
beforeEach(() => {
  previous = process.env[EVAL_DOMAIN_TOOLS_ENV];
  delete process.env[EVAL_DOMAIN_TOOLS_ENV];
});
afterEach(() => {
  if (previous === undefined) delete process.env[EVAL_DOMAIN_TOOLS_ENV];
  else process.env[EVAL_DOMAIN_TOOLS_ENV] = previous;
});

describe('解析器：三态 + fail-closed', () => {
  it('未设 / 空白 ⇒ unset（评测未开启，零行为）', () => {
    expect(parseEvalDomainToolAllowlist(undefined).kind).toBe('unset');
    expect(parseEvalDomainToolAllowlist('   ').kind).toBe('unset');
  });

  it('非 JSON / 非数组 / 空数组 / 含非法项 ⇒ invalid（整份不放行）', () => {
    expect(parseEvalDomainToolAllowlist('evaldomain__update_order').kind).toBe(
      'invalid'
    );
    expect(parseEvalDomainToolAllowlist('{"a":1}').kind).toBe('invalid');
    expect(parseEvalDomainToolAllowlist('[]').kind).toBe('invalid');
    expect(
      parseEvalDomainToolAllowlist('["evaldomain__update_order","bad name!"]')
        .kind
    ).toBe('invalid');
    expect(parseEvalDomainToolAllowlist('[1,2]').kind).toBe('invalid');
  });

  it('合法数组 ⇒ ready，去重', () => {
    const parsed = parseEvalDomainToolAllowlist(
      '["evaldomain__update_order","evaldomain__update_order"]'
    );
    expect(parsed.kind).toBe('ready');
    if (parsed.kind === 'ready') {
      expect([...parsed.names]).toEqual(['evaldomain__update_order']);
    }
  });
});

describe('放行口：只放名单内的非命令类工具', () => {
  it('① 未设 env ⇒ 评测注入的 MCP 写工具照旧 ask（行为逐字不变）', async () => {
    const d = await decide(domainTool);
    expect(d.type).toBe('ask');
  });

  it('② 名单命中 ⇒ allow', async () => {
    process.env[EVAL_DOMAIN_TOOLS_ENV] = JSON.stringify([
      'evaldomain__update_order',
    ]);
    const d = await decide(domainTool);
    expect(d.type).toBe('allow');
  });

  it('③ 名单未命中 ⇒ 仍 ask（白名单只放它列出的）', async () => {
    process.env[EVAL_DOMAIN_TOOLS_ENV] = JSON.stringify([
      'evaldomain__update_order',
    ]);
    expect((await decide(otherDomainTool)).type).toBe('ask');
    expect((await decide(userTool)).type).toBe('ask');
  });

  it('④ env 值非法 ⇒ 不放行（fail-closed，不因"写错了"而放宽）', async () => {
    process.env[EVAL_DOMAIN_TOOLS_ENV] = 'evaldomain__update_order';
    expect((await decide(domainTool)).type).toBe('ask');
    process.env[EVAL_DOMAIN_TOOLS_ENV] = '[]';
    expect((await decide(domainTool)).type).toBe('ask');
  });

  it('⑤ shell / 命令类工具即便写进名单也 ask（命令有独立安全闸）', async () => {
    process.env[EVAL_DOMAIN_TOOLS_ENV] = JSON.stringify(['bash']);
    expect((await decide(shellLike)).type).toBe('ask');
  });
});
