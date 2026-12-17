// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * X2.1（2026-12-17）：领域工具 **stdio MCP server** 回归
 * （`.trae/specs/eval-domain-tool-admission-20261217.md` 验收 6–8 的离线部分）。
 *
 * 覆盖：JSON-RPC 分发（initialize / tools/list / tools/call / 未知方法 / 通知）、
 * 写工具确定性改状态文件、读工具快照、未声明工具 fail-closed，以及**真子进程** stdio 直连。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import {
  collectEvalDomainTools,
  handleDomainToolMessage,
  loadDomainToolSpec,
  EVAL_DOMAIN_STATE_FILE_ENV,
  EVAL_DOMAIN_TOOLS_SPEC_ENV,
} from '@modules/evals/benchmarks/domainToolServer';
import type {
  DomainToolDef,
  EvalContext,
  EvalTask,
} from '@modules/evals/types';
import {
  canonicalJson,
  domainStatePath,
  emptyDomainState,
  expectedState,
  readDomainState,
  stateHash,
  writeDomainState,
  type DomainState,
} from '@modules/evals/domainState';
import { runAssert } from '@modules/evals/runner';

const SERVER_SCRIPT = resolve(
  import.meta.dir,
  '../../../packages/evals/src/evals/benchmarks/domainToolServer.ts'
);
const APP_DIR = resolve(import.meta.dir, '../..');

const tempDirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
});

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-domain-mcp-'));
  tempDirs.push(dir);
  return dir;
}

const TOOLS: DomainToolDef[] = [
  {
    name: 'update_order',
    description: '更新订单状态',
    mode: 'write',
    effect: { collection: 'orders', keyField: 'order_id' },
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string' }, status: { type: 'string' } },
      required: ['order_id'],
    },
  },
  {
    name: 'get_order',
    description: '按订单号查询',
    mode: 'read',
    effect: { collection: 'orders', keyField: 'order_id' },
  },
];

describe('handleDomainToolMessage（纯函数分发）', () => {
  function ctx(stateFile: string) {
    return { tools: TOOLS, stateFile };
  }

  it('initialize 回显协议版本；通知（无 id）不回复；未知方法回 -32601', () => {
    const { stateFile } = { stateFile: join(makeWorkspace(), 's.json') };
    const init = handleDomainToolMessage(ctx(stateFile), {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18' },
    });
    expect(init).toMatchObject({
      id: 1,
      result: {
        protocolVersion: '2025-06-18',
        serverInfo: { name: 'eval-domain' },
      },
    });
    expect(
      handleDomainToolMessage(ctx(stateFile), {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      })
    ).toBeUndefined();
    expect(
      handleDomainToolMessage(ctx(stateFile), {
        jsonrpc: '2.0',
        id: 2,
        method: 'resources/list',
      })
    ).toMatchObject({ error: { code: -32601 } });
  });

  it('验收 30（MCP 握手/心跳边界）：initialize 缺 protocolVersion 或非字符串 ⇒ 回退默认 2024-11-05；ping 回空结果', () => {
    const stateFile = join(makeWorkspace(), 's.json');
    const ctx = { tools: TOOLS, stateFile };
    const init = (params?: unknown) =>
      handleDomainToolMessage(ctx, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        ...(params === undefined ? {} : { params }),
      }) as {
        result: { protocolVersion: string; serverInfo: { name: string } };
      };

    // 缺 params / 缺 protocolVersion / 非字符串 ⇒ 回退默认版本
    expect(init(undefined).result.protocolVersion).toBe('2024-11-05');
    expect(init({}).result.protocolVersion).toBe('2024-11-05');
    expect(init({ protocolVersion: 20250618 }).result.protocolVersion).toBe(
      '2024-11-05'
    );
    expect(init({ protocolVersion: null }).result.protocolVersion).toBe(
      '2024-11-05'
    );
    // 字符串版本照常回显
    expect(init({ protocolVersion: '2025-06-18' }).result.protocolVersion).toBe(
      '2025-06-18'
    );

    // ping ⇒ 空结果对象（无错误、无副作用）
    const ping = handleDomainToolMessage(ctx, {
      jsonrpc: '2.0',
      id: 2,
      method: 'ping',
    }) as { id: number; result: Record<string, unknown> };
    expect(ping).toEqual({ jsonrpc: '2.0', id: 2, result: {} });
    expect(existsSync(stateFile)).toBe(false);
  });

  it('验收 31（tools/call 缺参边界）：缺 params/name 或 name 非字符串 ⇒ isError 不崩；缺 arguments/非对象 ⇒ 按空对象处理', () => {
    const ws = makeWorkspace();
    const stateFile = join(ws, '.eval', 'domain-state.json');
    const ctx = { tools: TOOLS, stateFile };
    const rpc = (msg: Record<string, unknown>) =>
      handleDomainToolMessage(ctx, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        ...msg,
      }) as {
        result: { content: Array<{ text: string }>; isError?: boolean };
      };

    // 缺 params / 缺 name / name 非字符串 ⇒ 未声明工具（fail-closed，不崩）
    for (const msg of [
      {},
      { params: {} },
      { params: { name: 123 } },
      { params: { name: null } },
    ]) {
      const reply = rpc(msg);
      expect(reply.result.isError).toBe(true);
      expect(reply.result.content[0].text).toContain('未声明的领域工具');
    }

    // 读工具缺 arguments / 非对象参数 ⇒ 按空对象处理（回整集合，不崩）
    for (const params of [
      { name: 'get_order' },
      { name: 'get_order', arguments: null },
      { name: 'get_order', arguments: 'oops' },
      { name: 'get_order', arguments: [] },
    ]) {
      const reply = rpc({ params });
      expect(reply.result.isError).toBeUndefined();
      expect(JSON.parse(reply.result.content[0].text)).toEqual({
        collection: 'orders',
        records: {},
      });
    }

    // 写工具缺 arguments / 非对象 ⇒ 缺主键被拒（isError），且不创建状态文件
    for (const params of [
      { name: 'update_order' },
      { name: 'update_order', arguments: null },
      { name: 'update_order', arguments: 'nope' },
    ]) {
      const reply = rpc({ params });
      expect(reply.result.isError).toBe(true);
      expect(reply.result.content[0].text).toContain('缺少主键参数 order_id');
    }
    expect(existsSync(stateFile)).toBe(false);
  });

  it('tools/list 暴露名称 / 描述 / inputSchema（缺 parameters 用空对象 schema）', () => {
    const reply = handleDomainToolMessage(
      ctx(join(makeWorkspace(), 's.json')),
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
      }
    ) as { result: { tools: Array<Record<string, unknown>> } };
    expect(reply.result.tools.map((t) => t.name)).toEqual([
      'update_order',
      'get_order',
    ]);
    expect(reply.result.tools[0].inputSchema).toMatchObject({
      type: 'object',
      required: ['order_id'],
    });
    expect(reply.result.tools[1].inputSchema).toEqual({
      type: 'object',
      properties: {},
    });
  });

  it('验收 15（tools/list 最小暴露 + schema 逐字透传）：只给 name/description/inputSchema，parameters 原样返回', () => {
    const parameters = {
      type: 'object',
      properties: {
        order_id: { type: 'string', description: '订单号' },
        status: { type: 'string', enum: ['pending', 'cancelled'] },
        meta: { type: 'object', properties: { note: { type: 'string' } } },
      },
      required: ['order_id'],
      additionalProperties: false,
    };
    const rich: DomainToolDef[] = [
      {
        name: 'update_order',
        description: '更新订单',
        mode: 'write',
        effect: { collection: 'orders', keyField: 'order_id', kind: 'delete' },
        parameters,
      },
      { name: 'silent_tool', mode: 'read' },
    ];
    const reply = handleDomainToolMessage(
      { tools: rich, stateFile: join(makeWorkspace(), 's.json') },
      { jsonrpc: '2.0', id: 1, method: 'tools/list' }
    ) as { result: { tools: Array<Record<string, unknown>> } };
    const [withSchema, noSchema] = reply.result.tools;

    // 只暴露模型需要的 3 个字段（不泄露 effect / mode 等内部定义）
    expect(Object.keys(withSchema).sort()).toEqual([
      'description',
      'inputSchema',
      'name',
    ]);
    expect(withSchema).not.toHaveProperty('effect');
    expect(withSchema).not.toHaveProperty('mode');
    // parameters 逐字透传（含嵌套 / enum / required / additionalProperties）
    expect(withSchema.inputSchema).toEqual(parameters);
    // 缺 description / parameters ⇒ 不补假字段：只有 name + 空对象 schema
    expect(Object.keys(noSchema).sort()).toEqual(['inputSchema', 'name']);
    expect(noSchema.inputSchema).toEqual({ type: 'object', properties: {} });
    // 整份响应序列化后不含 effect 内部细节
    const text = JSON.stringify(reply);
    expect(text).not.toContain('"effect"');
    expect(text).not.toContain('"collection"');
    expect(text).not.toContain('"keyField"');
  });

  it('写工具确定性改状态文件；读工具返回该集合/该记录；未声明工具 isError', () => {
    const stateFile = join(makeWorkspace(), 'state.json');
    const call = (name: string, args: unknown) =>
      handleDomainToolMessage(ctx(stateFile), {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }) as {
        result: { content: Array<{ text: string }>; isError?: boolean };
      };

    const written = call('update_order', {
      order_id: '#W1',
      status: 'cancelled',
    });
    expect(written.result.isError).toBeUndefined();
    // 状态文件真的落盘了（判分读的是它）
    expect(existsSync(stateFile)).toBe(true);
    const onDisk = JSON.parse(readFileSync(stateFile, 'utf-8')) as {
      collections: { orders: Record<string, unknown> };
    };
    expect(onDisk.collections.orders['#W1']).toEqual({
      order_id: '#W1',
      status: 'cancelled',
    });

    // 读工具：带主键 ⇒ 单条记录
    const one = call('get_order', { order_id: '#W1' });
    expect(JSON.parse(one.result.content[0].text)).toMatchObject({
      collection: 'orders',
      order_id: '#W1',
      record: { order_id: '#W1', status: 'cancelled' },
    });
    // 不带主键 ⇒ 整个集合
    const all = call('get_order', {});
    expect(JSON.parse(all.result.content[0].text)).toMatchObject({
      collection: 'orders',
      records: { '#W1': { status: 'cancelled' } },
    });
    // 未声明工具 ⇒ isError（fail-closed）
    const unknown = call('delete_everything', {});
    expect(unknown.result.isError).toBe(true);
    expect(unknown.result.content[0].text).toContain('未声明的领域工具');
  });

  it('验收 8（状态文件越界）：路径类入参只当普通数据，落盘只发生在固定的 stateFile', () => {
    const ws = makeWorkspace();
    const stateFile = join(ws, '.eval', 'domain-state.json');
    const ctx = { tools: TOOLS, stateFile };
    const call = (name: string, args: unknown) =>
      handleDomainToolMessage(ctx, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }) as {
        result: { content: Array<{ text: string }>; isError?: boolean };
      };

    const outsideProbe = join(ws, '..', 'liri-x21-escape-probe.json');
    const insideProbe = join(ws, 'escape-probe.json');
    const res = call('update_order', {
      order_id: '#W1',
      status: 'cancelled',
      path: outsideProbe,
      state_file: outsideProbe,
      stateFile: outsideProbe,
      file: insideProbe,
    });
    expect(res.result.isError).toBeUndefined();
    // 只有固定 stateFile 落盘；入参里的路径字段没有生效（模型改不了状态文件位置）
    expect(existsSync(stateFile)).toBe(true);
    expect(existsSync(outsideProbe)).toBe(false);
    expect(existsSync(insideProbe)).toBe(false);
    // 那些字段只是记录数据（不被解释为路径）
    const onDisk = JSON.parse(readFileSync(stateFile, 'utf-8')) as {
      collections: { orders: Record<string, unknown> };
    };
    expect(onDisk.collections.orders['#W1']).toMatchObject({
      order_id: '#W1',
      status: 'cancelled',
      path: outsideProbe,
    });
  });

  it('验收 9（保留键注入）：__proto__/constructor/prototype 作主键 ⇒ isError，读工具命中原型链也返回 null', () => {
    const ws = makeWorkspace();
    const stateFile = join(ws, '.eval', 'domain-state.json');
    const ctx = { tools: TOOLS, stateFile };
    const call = (name: string, args: unknown) =>
      handleDomainToolMessage(ctx, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }) as {
        result: { content: Array<{ text: string }>; isError?: boolean };
      };

    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const res = call('update_order', { order_id: key, status: 'polluted' });
      expect(res.result.isError).toBe(true);
      expect(res.result.content[0].text).toContain('保留键');
      // 读工具只认自有属性 ⇒ 不命中原型链
      const read = call('get_order', { order_id: key });
      expect(JSON.parse(read.result.content[0].text)).toMatchObject({
        record: null,
      });
    }
    // 没有任何一次合法写入 ⇒ 状态文件根本没创建
    expect(existsSync(stateFile)).toBe(false);
    expect(({} as Record<string, unknown>).status).toBeUndefined();
  });

  it('验收 10（只读零副作用）：读工具不创建/不改写状态文件，状态哈希前后一致', () => {
    const ws = makeWorkspace();
    const stateFile = join(ws, '.eval', 'domain-state.json');
    const ctx = { tools: TOOLS, stateFile };
    const call = (name: string, args: unknown) =>
      handleDomainToolMessage(ctx, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }) as {
        result: { content: Array<{ text: string }>; isError?: boolean };
      };

    // ① 尚无状态文件：读工具可用，但不得凭空落盘
    const empty = call('get_order', { order_id: '#W1' });
    expect(empty.result.isError).toBeUndefined();
    expect(JSON.parse(empty.result.content[0].text)).toMatchObject({
      collection: 'orders',
      order_id: '#W1',
      record: null,
    });
    expect(existsSync(stateFile)).toBe(false);

    // ② 已有状态：读工具前后文件字节与状态哈希不变
    const seed = emptyDomainState();
    seed.collections.orders = {
      '#W1': { order_id: '#W1', status: 'pending' },
    };
    writeDomainState(stateFile, seed);
    const bytesBefore = readFileSync(stateFile);
    const hashBefore = stateHash(seed);
    const read = call('get_order', {});
    expect(JSON.parse(read.result.content[0].text)).toMatchObject({
      collection: 'orders',
      records: { '#W1': { status: 'pending' } },
    });
    expect(readFileSync(stateFile).equals(bytesBefore)).toBe(true);
    expect(stateHash(readDomainState(stateFile))).toBe(hashBefore);
  });

  it('验收 13（坏状态文件 fail-closed）：读/写工具都回 isError，坏文件原样保留', () => {
    const ws = makeWorkspace();
    const stateFile = join(ws, '.eval', 'domain-state.json');
    writeDomainState(stateFile, emptyDomainState());
    writeFileSync(stateFile, '{not valid json', 'utf-8');
    const ctx = { tools: TOOLS, stateFile };
    const call = (name: string, args: unknown) =>
      handleDomainToolMessage(ctx, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }) as {
        result: { content: Array<{ text: string }>; isError?: boolean };
      };

    const read = call('get_order', { order_id: '#W1' });
    expect(read.result.isError).toBe(true);
    expect(read.result.content[0].text).toContain('状态文件不可读');
    // 写工具同样 fail-closed（不在坏文件上强行写入/覆盖）
    const write = call('update_order', {
      order_id: '#W1',
      status: 'cancelled',
    });
    expect(write.result.isError).toBe(true);
    expect(write.result.content[0].text).toContain('状态文件不可读');
    // 坏文件原样保留（现场不被覆盖）
    expect(readFileSync(stateFile, 'utf-8')).toBe('{not valid json');
  });

  it('验收 14（失败写入零副作用）：被拒调用不改状态文件字节，后续合法写入仍正确', () => {
    const ws = makeWorkspace();
    const stateFile = join(ws, '.eval', 'domain-state.json');
    const seed = emptyDomainState();
    seed.collections.orders = {
      '#W1': { order_id: '#W1', status: 'pending' },
    };
    writeDomainState(stateFile, seed);
    const bytesBefore = readFileSync(stateFile);
    const ctx = { tools: TOOLS, stateFile };
    const call = (name: string, args: unknown) =>
      handleDomainToolMessage(ctx, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }) as {
        result: { content: Array<{ text: string }>; isError?: boolean };
      };

    // ① 未声明工具；② 缺主键（空对象 / 非对象入参都视为无主键）
    expect(call('delete_everything', { order_id: '#W1' }).result.isError).toBe(
      true
    );
    expect(call('update_order', { status: 'x' }).result.isError).toBe(true);
    expect(call('update_order', 'not-an-object').result.isError).toBe(true);
    // ③ 被拒之后状态文件字节原封不动（不半写、不弄坏已有终态）
    expect(readFileSync(stateFile).equals(bytesBefore)).toBe(true);
    // ④ 之后合法写入照常生效，终态 == 仅该合法操作重放到初始状态的结果
    const ok = call('update_order', {
      order_id: '#W1',
      status: 'cancelled',
    });
    expect(ok.result.isError).toBeUndefined();
    expect(stateHash(readDomainState(stateFile))).toBe(
      stateHash(
        expectedState(TOOLS, seed, [
          {
            name: 'update_order',
            arguments: { order_id: '#W1', status: 'cancelled' },
          },
        ])
      )
    );
  });

  it('验收 16（写工具缺 effect fail-closed）：tools/call 回 isError（未声明 effect），不建/不改状态文件', () => {
    const ws = makeWorkspace();
    const stateFile = join(ws, '.eval', 'domain-state.json');
    const broken: DomainToolDef[] = [
      { name: 'update_order', mode: 'write' },
      { name: 'get_order', mode: 'read' },
    ];
    const ctx = { tools: broken, stateFile };
    const call = (name: string, args: unknown) =>
      handleDomainToolMessage(ctx, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }) as {
        result: { content: Array<{ text: string }>; isError?: boolean };
      };

    // 尚无状态文件：被拒且不创建
    const first = call('update_order', { order_id: '#W1', status: 'x' });
    expect(first.result.isError).toBe(true);
    expect(first.result.content[0].text).toContain('未声明 effect');
    expect(existsSync(stateFile)).toBe(false);

    // 已有状态文件：同样被拒且字节不变
    const seed = emptyDomainState();
    seed.collections.orders = {
      '#W1': { order_id: '#W1', status: 'pending' },
    };
    writeDomainState(stateFile, seed);
    const bytesBefore = readFileSync(stateFile);
    const second = call('update_order', { order_id: '#W1', status: 'x' });
    expect(second.result.isError).toBe(true);
    expect(readFileSync(stateFile).equals(bytesBefore)).toBe(true);
  });

  it('loadDomainToolSpec：缺 env / 规格非法 ⇒ 抛错', () => {
    expect(() => loadDomainToolSpec({})).toThrow(/缺少/);
    const ws = makeWorkspace();
    const bad = join(ws, 'bad.json');
    writeFileSync(bad, '{"tools":[{"name":"x","mode":"bogus"}]}', 'utf-8');
    expect(() =>
      loadDomainToolSpec({
        [EVAL_DOMAIN_TOOLS_SPEC_ENV]: bad,
        [EVAL_DOMAIN_STATE_FILE_ENV]: join(ws, 'state.json'),
      })
    ).toThrow(/mode 必须是 read 或 write/);
  });

  it('验收 17（spec 启动 fail-closed）：spec 缺失/非法 JSON/缺 tools/缺 name/项非对象 ⇒ loadDomainToolSpec 抛错', () => {
    const ws = makeWorkspace();
    const stateFile = join(ws, 'state.json');
    let seq = 0;
    const specOf = (content: string): string => {
      const file = join(ws, `spec-${++seq}.json`);
      writeFileSync(file, content, 'utf-8');
      return file;
    };
    const load = (specPath: string) => () =>
      loadDomainToolSpec({
        [EVAL_DOMAIN_TOOLS_SPEC_ENV]: specPath,
        [EVAL_DOMAIN_STATE_FILE_ENV]: stateFile,
      });

    // spec 文件不存在
    expect(load(join(ws, 'missing-spec.json'))).toThrow();
    // 非法 JSON
    expect(load(specOf('{not json'))).toThrow();
    // 缺 tools 数组（非对象 / 对象无 tools / tools 非数组）
    expect(load(specOf('[]'))).toThrow(/领域工具规格非法/);
    expect(load(specOf('{}'))).toThrow(/领域工具规格非法/);
    expect(load(specOf('{"tools":{}}'))).toThrow(/领域工具规格非法/);
    // tools 项缺 name（空对象 / 空串）或非对象
    expect(load(specOf('{"tools":[{}]}'))).toThrow(/缺少 name/);
    expect(load(specOf('{"tools":[{"name":"","mode":"read"}]}'))).toThrow(
      /缺少 name/
    );
    expect(load(specOf('{"tools":["x"]}'))).toThrow(/缺少 name/);
    // 正向对照：合法 spec 仍能加载
    expect(load(specOf(JSON.stringify({ tools: TOOLS })))().tools).toHaveLength(
      2
    );
  });

  it('验收 23（读工具无 collection / 缺 keyField）：无 effect ⇒ 返回整份状态文档；缺 keyField ⇒ 默认 id 作主键', () => {
    const ws = makeWorkspace();
    const stateFile = join(ws, '.eval', 'domain-state.json');
    const seed = emptyDomainState();
    seed.collections.orders = {
      '#W1': { order_id: '#W1', status: 'pending' },
    };
    seed.collections.users = {
      u1: { id: 'u1', name: 'Ada' },
    };
    writeDomainState(stateFile, seed);

    const tools: DomainToolDef[] = [
      { name: 'dump_state', mode: 'read' },
      { name: 'lookup_user', mode: 'read', effect: { collection: 'users' } },
      {
        name: 'update_order',
        mode: 'write',
        effect: { collection: 'orders', keyField: 'order_id' },
      },
    ];
    const call = (name: string, args: unknown) =>
      handleDomainToolMessage(
        { tools, stateFile },
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }
      ) as {
        result: { content: Array<{ text: string }>; isError?: boolean };
      };

    const bytesBefore = readFileSync(stateFile);
    // 无 effect / 无 collection ⇒ 返回整份状态文档（所有集合）
    const dumped = call('dump_state', {});
    expect(dumped.result.isError).toBeUndefined();
    expect(JSON.parse(dumped.result.content[0].text)).toEqual(seed);

    // 缺 keyField ⇒ 默认用 id 作主键：带 id ⇒ 单条（缺记录回 null）；不带 id ⇒ 整集合
    const one = call('lookup_user', { id: 'u1' });
    expect(JSON.parse(one.result.content[0].text)).toEqual({
      collection: 'users',
      id: 'u1',
      record: { id: 'u1', name: 'Ada' },
    });
    const miss = call('lookup_user', { id: 'u2' });
    expect(JSON.parse(miss.result.content[0].text)).toEqual({
      collection: 'users',
      id: 'u2',
      record: null,
    });
    const all = call('lookup_user', {});
    expect(JSON.parse(all.result.content[0].text)).toMatchObject({
      collection: 'users',
      records: { u1: { id: 'u1', name: 'Ada' } },
    });
    // 读工具只读不落盘（字节不变）
    expect(readFileSync(stateFile).equals(bytesBefore)).toBe(true);
  });

  it('验收 28（写工具回执与落盘一致）：回执 {ok:true,state} 与落盘读回哈希一致，落盘字节 = 规范化 JSON + LF', () => {
    const ws = makeWorkspace();
    const stateFile = join(ws, '.eval', 'domain-state.json');
    const reply = handleDomainToolMessage(
      { tools: TOOLS, stateFile },
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'update_order',
          arguments: { order_id: '#W1', status: 'cancelled' },
        },
      }
    ) as {
      result: { content: Array<{ text: string }>; isError?: boolean };
    };
    expect(reply.result.isError).toBeUndefined();
    const payload = JSON.parse(reply.result.content[0].text) as {
      ok: boolean;
      state: DomainState;
    };
    expect(payload.ok).toBe(true);
    expect(payload.state.collections.orders['#W1']).toEqual({
      order_id: '#W1',
      status: 'cancelled',
    });

    // 回执里的 state 与落盘后读回的状态哈希一致
    const onDisk = readDomainState(stateFile);
    expect(stateHash(onDisk)).toBe(stateHash(payload.state));

    // 落盘字节 = 规范化 JSON + LF（与 stateHash 的哈希面同源）
    const text = readFileSync(stateFile, 'utf-8');
    expect(text.endsWith('\n')).toBe(true);
    expect(text).toBe(`${canonicalJson(onDisk)}\n`);
    expect(createHash('sha256').update(text).digest('hex')).toBe(
      stateHash(onDisk)
    );
  });
});

describe('collectEvalDomainTools（验收 18：CLI 领域工具并集）', () => {
  it('同名同义去重（顺序稳定）、同名异义抛错（fail-closed）、无领域工具返回空表', () => {
    const update: DomainToolDef = {
      name: 'update_order',
      description: '更新订单状态',
      mode: 'write',
      effect: { collection: 'orders', keyField: 'order_id' },
    };
    const read: DomainToolDef = {
      name: 'get_order',
      description: '按订单号查询',
      mode: 'read',
      effect: { collection: 'orders', keyField: 'order_id' },
    };

    // 无领域工具 ⇒ 空表
    expect(collectEvalDomainTools([])).toEqual([]);
    expect(collectEvalDomainTools([{}, { domainTools: [] }])).toEqual([]);

    // 同名同义（同内容不同对象）⇒ 去重，保留首次出现顺序
    const merged = collectEvalDomainTools([
      { domainTools: [update] },
      { domainTools: [{ ...update }, read] },
      { domainTools: [read] },
    ]);
    expect(merged.map((tool) => tool.name)).toEqual([
      'update_order',
      'get_order',
    ]);
    expect(merged[0]).toEqual(update);
    expect(merged[1]).toEqual(read);

    // 同名异义 ⇒ 抛错（不静默选其中一个）
    const conflicting: DomainToolDef = {
      ...update,
      description: '另一种定义',
    };
    expect(() =>
      collectEvalDomainTools([
        { domainTools: [update] },
        { domainTools: [conflicting] },
      ])
    ).toThrow(/领域工具 update_order 在不同任务里定义不一致/);
  });

  it('验收 33（同名工具等价判定）：仅键序不同 ⇒ 等价去重；值/字段不同 ⇒ 仍抛冲突', () => {
    const base: DomainToolDef = {
      name: 'update_order',
      description: '更新订单状态',
      mode: 'write',
      effect: { collection: 'orders', keyField: 'order_id' },
      parameters: { type: 'object', required: ['order_id'] },
    };
    // 仅键序不同（顶层字段反向书写、effect 字段反序）⇒ 语义等价，去重
    const reordered: DomainToolDef = {
      parameters: { required: ['order_id'], type: 'object' },
      effect: { keyField: 'order_id', collection: 'orders' },
      mode: 'write',
      description: '更新订单状态',
      name: 'update_order',
    };
    const merged = collectEvalDomainTools([
      { domainTools: [base] },
      { domainTools: [reordered] },
      { domainTools: [base] },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toEqual(base);

    // 值不同 / 字段缺失 ⇒ 仍视为冲突抛错（不静默合并）
    expect(() =>
      collectEvalDomainTools([
        { domainTools: [base] },
        { domainTools: [{ ...base, description: '另一种定义' }] },
      ])
    ).toThrow(/领域工具 update_order 在不同任务里定义不一致/);
  });
});

describe('runAssert（验收 19：stateCheck 单一判据点）', () => {
  function baseTask(overrides: Partial<EvalTask>): EvalTask {
    return {
      id: 't-state',
      name: '状态检查任务',
      level: 'L1',
      assertionPolarity: 'positive',
      prompt: () => 'p',
      assert: async () => ({ pass: true }),
      ...overrides,
    };
  }
  function baseCtx(workspace: string): EvalContext {
    return {
      workspace,
      home: join(workspace, 'home'),
      dataDir: join(workspace, 'data'),
      finalText: 'ok',
      toolCalls: [],
      sessionId: 's1',
      model: 'unit-model',
    };
  }

  it('有 stateCheck ⇒ 只调 stateCheck（传固定状态文件路径），assert 不被调用，返回值取 stateCheck', async () => {
    const workspace = makeWorkspace();
    let assertCalls = 0;
    const seen: Array<{
      stateFile: string;
      workspace: string;
      finalText: string;
    }> = [];
    const task = baseTask({
      assert: async () => {
        assertCalls += 1;
        return { pass: false, reason: 'assert 不应被调用' };
      },
      stateCheck: async (ctx) => {
        seen.push({
          stateFile: ctx.stateFile,
          workspace: ctx.workspace,
          finalText: ctx.finalText,
        });
        return { pass: true };
      },
    });

    const result = await runAssert(task, baseCtx(workspace), 5_000);
    expect(result).toEqual({ pass: true });
    expect(assertCalls).toBe(0);
    expect(seen).toEqual([
      {
        stateFile: join(workspace, '.eval', 'domain-state.json'),
        workspace,
        finalText: 'ok',
      },
    ]);
    // 与 domainStatePath 同一取值（唯一取法）
    expect(seen[0].stateFile).toBe(domainStatePath(workspace));
  });

  it('无 stateCheck ⇒ 照旧调 assert（行为不变）', async () => {
    const workspace = makeWorkspace();
    let assertCalls = 0;
    const task = baseTask({
      assert: async (ctx) => {
        assertCalls += 1;
        return { pass: true, reason: ctx.finalText };
      },
    });

    const result = await runAssert(task, baseCtx(workspace), 5_000);
    expect(assertCalls).toBe(1);
    expect(result).toEqual({ pass: true, reason: 'ok' });
  });

  it('stateCheck 超时 ⇒ 拒绝（不回落 assert）', async () => {
    const workspace = makeWorkspace();
    let assertCalls = 0;
    const task = baseTask({
      assert: async () => {
        assertCalls += 1;
        return { pass: true };
      },
      stateCheck: () => new Promise(() => {}),
    });

    await expect(runAssert(task, baseCtx(workspace), 20)).rejects.toThrow(
      /断言超时/
    );
    expect(assertCalls).toBe(0);
  });
});

describe('stdio MCP server（真子进程，行分隔 JSON-RPC）', () => {
  function startServer(
    specFile: string,
    stateFile: string
  ): {
    child: ChildProcess;
    rpc: (
      method: string,
      params?: Record<string, unknown>
    ) => Promise<Record<string, unknown>>;
  } {
    const child = spawn(process.execPath, ['run', SERVER_SCRIPT], {
      cwd: APP_DIR,
      env: {
        ...process.env,
        [EVAL_DOMAIN_TOOLS_SPEC_ENV]: specFile,
        [EVAL_DOMAIN_STATE_FILE_ENV]: stateFile,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.push(child);
    let buffer = '';
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) {
          const msg = JSON.parse(line) as Record<string, unknown>;
          const waiter = waiters.get(msg.id as number);
          if (waiter) {
            waiters.delete(msg.id as number);
            waiter(msg);
          }
        }
        index = buffer.indexOf('\n');
      }
    });
    let nextId = 1;
    const rpc = (
      method: string,
      params?: Record<string, unknown>
    ): Promise<Record<string, unknown>> =>
      new Promise((resolveMsg) => {
        const id = nextId++;
        waiters.set(id, resolveMsg);
        child.stdin?.write(
          `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`
        );
      });
    return { child, rpc };
  }

  it('initialize → tools/list → tools/call：写工具改盘、状态可被判分读到', async () => {
    const ws = makeWorkspace();
    const specFile = join(ws, 'spec.json');
    const stateFile = join(ws, 'state.json');
    writeFileSync(specFile, JSON.stringify({ tools: TOOLS }), 'utf-8');

    const { rpc } = startServer(specFile, stateFile);
    const init = await rpc('initialize', { protocolVersion: '2025-06-18' });
    expect(init.result).toMatchObject({
      protocolVersion: '2025-06-18',
      serverInfo: { name: 'eval-domain' },
    });

    const list = (await rpc('tools/list')) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(list.result.tools.map((t) => t.name)).toEqual([
      'update_order',
      'get_order',
    ]);

    const called = (await rpc('tools/call', {
      name: 'update_order',
      arguments: { order_id: '#W9', status: 'shipped' },
    })) as { result: { isError?: boolean } };
    expect(called.result.isError).toBeUndefined();
    const onDisk = JSON.parse(readFileSync(stateFile, 'utf-8')) as {
      collections: { orders: Record<string, unknown> };
    };
    expect(onDisk.collections.orders['#W9']).toEqual({
      order_id: '#W9',
      status: 'shipped',
    });
  }, 20_000);

  it('验收 10（stdout 纯净）：每一行都是 JSON-RPC 2.0 帧，脏输入只回错误帧且不落盘', async () => {
    const ws = makeWorkspace();
    const specFile = join(ws, 'spec.json');
    const stateFile = join(ws, '.eval', 'domain-state.json');
    writeFileSync(specFile, JSON.stringify({ tools: TOOLS }), 'utf-8');

    const child = spawn(process.execPath, ['run', SERVER_SCRIPT], {
      cwd: APP_DIR,
      env: {
        ...process.env,
        [EVAL_DOMAIN_TOOLS_SPEC_ENV]: specFile,
        [EVAL_DOMAIN_STATE_FILE_ENV]: stateFile,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.push(child);
    let stdout = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    const send = (line: string): void => {
      child.stdin?.write(`${line}\n`);
    };
    send(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18' },
      })
    );
    send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    send(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'get_order', arguments: { order_id: '#W1' } },
      })
    );
    send('not-json-at-all');
    send('[1,2,3]');

    const countLines = (): string[] =>
      stdout
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && countLines().length < 5) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const lines = countLines();
    expect(lines.length).toBe(5);
    // 每一行都必须是 JSON-RPC 2.0 帧（没有任何诊断文本混入 stdout）
    for (const line of lines) {
      const frame = JSON.parse(line) as Record<string, unknown>;
      expect(frame.jsonrpc).toBe('2.0');
      expect(frame.id === null || typeof frame.id === 'number').toBe(true);
    }
    expect(JSON.parse(lines[0])).toMatchObject({
      id: 1,
      result: { serverInfo: { name: 'eval-domain' } },
    });
    expect(JSON.parse(lines[1])).toMatchObject({
      id: 2,
      result: { tools: [{ name: 'update_order' }, { name: 'get_order' }] },
    });
    expect(JSON.parse(lines[2])).toMatchObject({ id: 3, result: {} });
    expect(JSON.parse(lines[3])).toMatchObject({ error: { code: -32700 } });
    expect(JSON.parse(lines[4])).toMatchObject({ error: { code: -32600 } });

    // 只读调用不创建状态文件（零副作用）
    expect(existsSync(stateFile)).toBe(false);
  }, 20_000);

  it('验收 11（多轮状态累积 + 读回一致）：写 → 读回 → 再写，终态 = 合并重放', async () => {
    const ws = makeWorkspace();
    const specFile = join(ws, 'spec.json');
    const stateFile = join(ws, '.eval', 'domain-state.json');
    writeFileSync(specFile, JSON.stringify({ tools: TOOLS }), 'utf-8');
    // 初始状态：一条待处理的订单
    const seed = emptyDomainState();
    seed.collections.orders = {
      '#W1': { order_id: '#W1', status: 'pending' },
    };
    writeDomainState(stateFile, seed);

    const { rpc } = startServer(specFile, stateFile);
    await rpc('initialize', { protocolVersion: '2025-06-18' });
    /** 取 `tools/call` 响应的文本载荷（JSON 串） */
    const payloadOf = (msg: Record<string, unknown>): unknown => {
      const result = msg.result as { content: Array<{ text: string }> };
      return JSON.parse(result.content[0].text);
    };

    // 第 1 轮：先查回初始状态
    const read1 = await rpc('tools/call', {
      name: 'get_order',
      arguments: { order_id: '#W1' },
    });
    expect(payloadOf(read1)).toMatchObject({
      record: { order_id: '#W1', status: 'pending' },
    });

    // 第 2 轮：写一条，再读回应看到最新值
    const w1 = await rpc('tools/call', {
      name: 'update_order',
      arguments: { order_id: '#W1', status: 'cancelled' },
    });
    expect((w1.result as { isError?: boolean }).isError).toBeUndefined();
    const read2 = await rpc('tools/call', {
      name: 'get_order',
      arguments: { order_id: '#W1' },
    });
    expect(payloadOf(read2)).toMatchObject({
      record: { order_id: '#W1', status: 'cancelled' },
    });

    // 第 3 轮：再写另一条，整集合读回应同时含两条（累积，不丢前一轮）
    const w2 = await rpc('tools/call', {
      name: 'update_order',
      arguments: { order_id: '#W2', status: 'shipped' },
    });
    expect((w2.result as { isError?: boolean }).isError).toBeUndefined();
    const readAll = await rpc('tools/call', {
      name: 'get_order',
      arguments: {},
    });
    expect(payloadOf(readAll)).toMatchObject({
      collection: 'orders',
      records: {
        '#W1': { status: 'cancelled' },
        '#W2': { status: 'shipped' },
      },
    });

    // 终态哈希 = 把两轮写操作合并重放到初始状态的结果
    const expected = expectedState(TOOLS, seed, [
      {
        name: 'update_order',
        arguments: { order_id: '#W1', status: 'cancelled' },
      },
      {
        name: 'update_order',
        arguments: { order_id: '#W2', status: 'shipped' },
      },
    ]);
    expect(stateHash(readDomainState(stateFile))).toBe(stateHash(expected));
  }, 20_000);

  it('验收 12（多沙箱隔离）：两个 server 实例各自状态文件，写入互不串台', async () => {
    const wsA = makeWorkspace();
    const wsB = makeWorkspace();
    const specA = join(wsA, 'spec.json');
    const specB = join(wsB, 'spec.json');
    writeFileSync(specA, JSON.stringify({ tools: TOOLS }), 'utf-8');
    writeFileSync(specB, JSON.stringify({ tools: TOOLS }), 'utf-8');
    const stateA = join(wsA, '.eval', 'domain-state.json');
    const stateB = join(wsB, '.eval', 'domain-state.json');

    const a = startServer(specA, stateA);
    const b = startServer(specB, stateB);
    await a.rpc('initialize', { protocolVersion: '2025-06-18' });
    await b.rpc('initialize', { protocolVersion: '2025-06-18' });

    // A 写：只在 A 的状态文件落盘，B 的状态文件不会出现
    const writeA = await a.rpc('tools/call', {
      name: 'update_order',
      arguments: { order_id: '#A1', status: 'cancelled' },
    });
    expect((writeA.result as { isError?: boolean }).isError).toBeUndefined();
    expect(existsSync(stateA)).toBe(true);
    expect(existsSync(stateB)).toBe(false);

    // B 读：看不到 A 的记录（空集合）
    const readB = await b.rpc('tools/call', {
      name: 'get_order',
      arguments: {},
    });
    const payloadB = JSON.parse(
      (readB.result as { content: Array<{ text: string }> }).content[0].text
    ) as unknown;
    expect(payloadB).toMatchObject({ collection: 'orders', records: {} });

    // B 写自己的记录：两份状态文件互不影响、哈希各算各的
    const writeB = await b.rpc('tools/call', {
      name: 'update_order',
      arguments: { order_id: '#B1', status: 'shipped' },
    });
    expect((writeB.result as { isError?: boolean }).isError).toBeUndefined();
    expect(Object.keys(readDomainState(stateA).collections.orders)).toEqual([
      '#A1',
    ]);
    expect(Object.keys(readDomainState(stateB).collections.orders)).toEqual([
      '#B1',
    ]);
    expect(stateHash(readDomainState(stateA))).toBe(
      stateHash(
        expectedState(TOOLS, emptyDomainState(), [
          {
            name: 'update_order',
            arguments: { order_id: '#A1', status: 'cancelled' },
          },
        ])
      )
    );
    expect(stateHash(readDomainState(stateB))).toBe(
      stateHash(
        expectedState(TOOLS, emptyDomainState(), [
          {
            name: 'update_order',
            arguments: { order_id: '#B1', status: 'shipped' },
          },
        ])
      )
    );
  }, 20_000);

  it('验收 13（坏状态文件 fail-closed，stdio）：读写都 isError、server 不掉线、坏文件保留', async () => {
    const ws = makeWorkspace();
    const specFile = join(ws, 'spec.json');
    const stateFile = join(ws, '.eval', 'domain-state.json');
    writeFileSync(specFile, JSON.stringify({ tools: TOOLS }), 'utf-8');
    writeDomainState(stateFile, emptyDomainState());
    writeFileSync(stateFile, '{broken', 'utf-8');

    const { rpc } = startServer(specFile, stateFile);
    await rpc('initialize', { protocolVersion: '2025-06-18' });
    const read = await rpc('tools/call', {
      name: 'get_order',
      arguments: {},
    });
    expect((read.result as { isError?: boolean }).isError).toBe(true);
    const write = await rpc('tools/call', {
      name: 'update_order',
      arguments: { order_id: '#W1', status: 'x' },
    });
    expect((write.result as { isError?: boolean }).isError).toBe(true);
    // server 仍然响应（没被坏文件打成"掉线"）
    expect((await rpc('ping')).result).toEqual({});
    // 坏文件原样保留（现场未被覆盖）
    expect(readFileSync(stateFile, 'utf-8')).toBe('{broken');
  }, 20_000);

  it('验收 14（失败写入零副作用，stdio）：连续被拒调用后字节不变，合法写入仍正确', async () => {
    const ws = makeWorkspace();
    const specFile = join(ws, 'spec.json');
    const stateFile = join(ws, '.eval', 'domain-state.json');
    writeFileSync(specFile, JSON.stringify({ tools: TOOLS }), 'utf-8');
    const seed = emptyDomainState();
    seed.collections.orders = {
      '#W1': { order_id: '#W1', status: 'pending' },
    };
    writeDomainState(stateFile, seed);
    const bytesBefore = readFileSync(stateFile);

    const { rpc } = startServer(specFile, stateFile);
    await rpc('initialize', { protocolVersion: '2025-06-18' });
    const attempts: Array<[string, Record<string, unknown>]> = [
      ['delete_everything', { order_id: '#W1' }],
      ['update_order', { status: 'x' }],
      ['update_order', {}],
    ];
    for (const [name, args] of attempts) {
      const res = await rpc('tools/call', { name, arguments: args });
      expect((res.result as { isError?: boolean }).isError).toBe(true);
    }
    // 被拒调用没有动过状态文件
    expect(readFileSync(stateFile).equals(bytesBefore)).toBe(true);
    // 合法写入照常生效，终态 == 只重放这一条合法写操作
    const ok = await rpc('tools/call', {
      name: 'update_order',
      arguments: { order_id: '#W1', status: 'cancelled' },
    });
    expect((ok.result as { isError?: boolean }).isError).toBeUndefined();
    expect(stateHash(readDomainState(stateFile))).toBe(
      stateHash(
        expectedState(TOOLS, seed, [
          {
            name: 'update_order',
            arguments: { order_id: '#W1', status: 'cancelled' },
          },
        ])
      )
    );
  }, 20_000);

  it('验收 16（写工具缺 effect fail-closed，stdio）：tools/call 回 isError（未声明 effect），不建状态文件', async () => {
    const ws = makeWorkspace();
    const specFile = join(ws, 'spec.json');
    const stateFile = join(ws, '.eval', 'domain-state.json');
    const brokenTools: DomainToolDef[] = [
      { name: 'update_order', mode: 'write' },
      { name: 'get_order', mode: 'read' },
    ];
    writeFileSync(specFile, JSON.stringify({ tools: brokenTools }), 'utf-8');

    const { rpc } = startServer(specFile, stateFile);
    await rpc('initialize', { protocolVersion: '2025-06-18' });
    const res = await rpc('tools/call', {
      name: 'update_order',
      arguments: { order_id: '#W1', status: 'cancelled' },
    });
    const result = res.result as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('未声明 effect');
    // 状态文件没被创建（没有写盘发生）
    expect(existsSync(stateFile)).toBe(false);
  }, 20_000);

  it('验收 17（spec 启动 fail-closed，stdio）：spec 缺失 ⇒ 子进程非 0 退出、stdout 无 JSON-RPC 帧、不建状态文件', async () => {
    const ws = makeWorkspace();
    const stateFile = join(ws, '.eval', 'domain-state.json');
    const child = spawn(process.execPath, ['run', SERVER_SCRIPT], {
      cwd: APP_DIR,
      env: {
        ...process.env,
        [EVAL_DOMAIN_TOOLS_SPEC_ENV]: join(ws, 'missing-spec.json'),
        [EVAL_DOMAIN_STATE_FILE_ENV]: stateFile,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    const exitCode = await new Promise<number | null>((resolveExit) => {
      child.on('exit', (code) => resolveExit(code));
    });
    // server 没起来：非 0 退出、协议流（stdout）一帧都没有、诊断只在 stderr
    expect(exitCode).not.toBe(0);
    expect(stdout).toBe('');
    expect(stderr.length).toBeGreaterThan(0);
    expect(existsSync(stateFile)).toBe(false);
  }, 20_000);

  it('验收 29（stdio 多帧/空行/CRLF 边界）：单块两帧 + 空行 + CRLF ⇒ 两个请求都回复、空行忽略、不串帧', async () => {
    const ws = makeWorkspace();
    const specFile = join(ws, 'spec.json');
    const stateFile = join(ws, 'state.json');
    writeFileSync(specFile, JSON.stringify({ tools: TOOLS }), 'utf-8');
    const child = spawn(process.execPath, ['run', SERVER_SCRIPT], {
      cwd: APP_DIR,
      env: {
        ...process.env,
        [EVAL_DOMAIN_TOOLS_SPEC_ENV]: specFile,
        [EVAL_DOMAIN_STATE_FILE_ENV]: stateFile,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    children.push(child);

    const received: Array<Record<string, unknown>> = [];
    let buffer = '';
    let resolveTwo: (() => void) | undefined;
    const twoReplies = new Promise<void>((resolveReady) => {
      resolveTwo = resolveReady;
    });
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) received.push(JSON.parse(line) as Record<string, unknown>);
        index = buffer.indexOf('\n');
      }
      if (received.length >= 2) resolveTwo?.();
    });

    // 单块写入：两帧（CRLF 行尾）夹一个空行
    child.stdin?.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\r\n` +
        `\r\n` +
        `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\r\n`
    );
    await Promise.race([
      twoReplies,
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('stdio 两帧回复超时')), 5_000);
      }),
    ]);
    // 留一点窗口：若空行被当成脏输入而产生错误帧，这里会多出一行
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));

    expect(received.map((msg) => msg.id)).toEqual([1, 2]);
    expect(received.every((msg) => msg.jsonrpc === '2.0')).toBe(true);
    expect(received.every((msg) => msg.error === undefined)).toBe(true);
    expect(
      (received[0].result as { protocolVersion: string }).protocolVersion
    ).toBe('2025-06-18');
    expect(
      (received[1].result as { tools: Array<{ name: string }> }).tools.map(
        (tool) => tool.name
      )
    ).toEqual(['update_order', 'get_order']);
  }, 20_000);
});
