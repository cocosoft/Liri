// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * X2.1 领域状态层回归（2026-12-17，`.trae/specs/agent-benchmark-interop-20261216.md` §11）
 *
 * 覆盖：规范化 JSON / 终态哈希的**顺序无关**与跨平台字节稳定、写工具效果的确定性应用、
 * 两种判据（重放 vs 状态文件）的通过/失败语义，以及全部 fail-closed 分支。
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import {
  applyDomainActions,
  canonicalJson,
  checkReplayedState,
  checkStateFileHash,
  domainStatePath,
  emptyDomainState,
  expectedState,
  readDomainState,
  stateHash,
  writeDomainState,
  type DomainAction,
  type DomainState,
} from '@modules/evals/domainState';
import type { DomainToolDef } from '@modules/evals/types';

const tempDirs: string[] = [];
afterEach(() => {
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
  const dir = mkdtempSync(join(tmpdir(), 'liri-domain-state-'));
  tempDirs.push(dir);
  return dir;
}

/** 领域工具定义：两条写、一条读（与 τ-bench retail 的形态同构） */
const TOOLS: DomainToolDef[] = [
  {
    name: 'update_order',
    description: '更新订单',
    mode: 'write',
    effect: { collection: 'orders', keyField: 'order_id' },
    parameters: { type: 'object' },
  },
  {
    name: 'cancel_order',
    mode: 'write',
    effect: { collection: 'orders', keyField: 'order_id', kind: 'delete' },
  },
  {
    name: 'get_order',
    mode: 'read',
  },
];

const UPDATE_A: DomainAction = {
  name: 'update_order',
  arguments: { order_id: 'A1', status: 'cancelled', reason: 'user_request' },
};
const UPDATE_B: DomainAction = {
  name: 'update_order',
  arguments: { order_id: 'A2', status: 'shipped' },
};

describe('规范化 JSON 与终态哈希', () => {
  it('键序不影响哈希；数组顺序承载语义（顺序不同 ⇒ 哈希不同）', () => {
    const left: DomainState = {
      version: 1,
      collections: { orders: { A1: { b: 1, a: 2 } } },
    };
    const right: DomainState = {
      version: 1,
      collections: { orders: { A1: { a: 2, b: 1 } } },
    };
    expect(stateHash(left)).toBe(stateHash(right));
    expect(canonicalJson({ list: [1, 2] })).not.toBe(
      canonicalJson({ list: [2, 1] })
    );
    // sha256 固定长度十六进制（报告里直接引用，不再二次加工）
    expect(stateHash(left)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('落盘用规范化 JSON + LF + 结尾换行（跨平台/容器逐字节一致）', () => {
    const workspace = makeWorkspace();
    const file = domainStatePath(workspace);
    const state: DomainState = {
      version: 1,
      collections: { orders: { A1: { status: 'new', order_id: 'A1' } } },
    };
    writeDomainState(file, state);
    const raw = readFileSync(file, 'utf-8');
    expect(raw.includes('\r')).toBe(false);
    expect(raw.endsWith('\n')).toBe(true);
    expect(raw.trimEnd()).toBe(canonicalJson(state));
    // 读回逐值等价
    expect(readDomainState(file)).toEqual(state);
    // 哈希覆盖**落盘字节** ⇒ 报告里的哈希 = 状态文件的 sha256sum（外部/容器可独立复算）
    expect(createHash('sha256').update(readFileSync(file)).digest('hex')).toBe(
      stateHash(state)
    );
  });

  it('状态文件不存在 ⇒ 空状态；形态非法 ⇒ 抛错（不猜）', () => {
    const workspace = makeWorkspace();
    expect(readDomainState(domainStatePath(workspace))).toEqual(
      emptyDomainState()
    );
    const bad = domainStatePath(workspace);
    writeDomainState(bad, emptyDomainState());
    writeFileSync(bad, '{"version":2,"collections":{}}', 'utf-8');
    expect(() => readDomainState(bad)).toThrow(/形态非法/);
  });

  it('验收 32（readDomainState 形态校验边界）：数组/非对象容器 ⇒ 抛「形态非法」；合法形态读回原样', () => {
    const workspace = makeWorkspace();
    const file = domainStatePath(workspace);

    // 合法形态：带记录集合读回原样
    const withRecords = emptyDomainState();
    withRecords.collections.orders = {
      A1: { order_id: 'A1', status: 'pending' },
    };
    writeDomainState(file, withRecords);
    expect(readDomainState(file)).toEqual(withRecords);
    // 合法空集合同样可读
    writeDomainState(file, emptyDomainState());
    expect(readDomainState(file)).toEqual(emptyDomainState());

    // 非法形态：数组容器 / 非对象容器 / 标量记录 ⇒ 一律抛「形态非法」
    const invalid: unknown[] = [
      [],
      { version: 1, collections: [] },
      { version: 1, collections: { orders: [] } },
      { version: 1, collections: { orders: { A1: [] } } },
      { version: 1, collections: { orders: { A1: 'oops' } } },
      { version: 1, collections: { orders: null } },
      { version: 1, collections: { orders: 42 } },
      { version: 1 },
      { collections: {} },
      { version: 2, collections: {} },
    ];
    for (const payload of invalid) {
      writeFileSync(file, JSON.stringify(payload), 'utf-8');
      expect(() => readDomainState(file)).toThrow(/形态非法/);
    }
  });
});

describe('写工具效果的确定性应用', () => {
  it('upsert 到不同记录 ⇒ 与写入顺序无关；同键覆盖以最后一次为准', () => {
    const one = applyDomainActions(TOOLS, emptyDomainState(), [
      UPDATE_A,
      UPDATE_B,
    ]);
    const two = applyDomainActions(TOOLS, emptyDomainState(), [
      UPDATE_B,
      UPDATE_A,
    ]);
    expect(one.error).toBeUndefined();
    expect(two.error).toBeUndefined();
    expect(stateHash(one.state)).toBe(stateHash(two.state));

    // 同键两次 upsert：终态取最后一次（官方 DB 的 UPDATE 语义）
    const overwritten = applyDomainActions(TOOLS, emptyDomainState(), [
      UPDATE_A,
      {
        name: 'update_order',
        arguments: { order_id: 'A1', status: 'shipped' },
      },
    ]);
    expect(overwritten.state.collections.orders.A1).toEqual({
      order_id: 'A1',
      status: 'shipped',
    });

    // delete 生效（集合保留、记录移除）
    const cancelled = applyDomainActions(TOOLS, emptyDomainState(), [
      UPDATE_A,
      { name: 'cancel_order', arguments: { order_id: 'A1' } },
    ]);
    expect(cancelled.error).toBeUndefined();
    expect(cancelled.state.collections.orders).toEqual({});
  });

  it('验收 24（delete 工具语义边界）：删已有记录生效、删不存在主键不报错也不臆造记录、缺 kind 默认 upsert', () => {
    const seeded = emptyDomainState();
    seeded.collections.orders = {
      A1: { order_id: 'A1', status: 'pending' },
      A2: { order_id: 'A2', status: 'shipped' },
    };

    // 删已有主键：只删该记录，同集合其他记录不受影响
    const one = applyDomainActions(TOOLS, seeded, [
      { name: 'cancel_order', arguments: { order_id: 'A1' } },
    ]);
    expect(one.error).toBeUndefined();
    expect(one.state.collections.orders).toEqual({
      A2: { order_id: 'A2', status: 'shipped' },
    });

    // 删不存在主键：不报错、不臆造记录；重复删幂等
    const missing = applyDomainActions(TOOLS, seeded, [
      { name: 'cancel_order', arguments: { order_id: 'A999' } },
      { name: 'cancel_order', arguments: { order_id: 'A999' } },
    ]);
    expect(missing.error).toBeUndefined();
    expect(missing.state.collections.orders).toEqual(seeded.collections.orders);
    expect(
      Object.prototype.hasOwnProperty.call(
        missing.state.collections.orders,
        'A999'
      )
    ).toBe(false);

    // 先删后写同键：记录以新内容回来（delete 不是软删）
    const reinsert = applyDomainActions(TOOLS, seeded, [
      { name: 'cancel_order', arguments: { order_id: 'A1' } },
      {
        name: 'update_order',
        arguments: { order_id: 'A1', status: 'recreated' },
      },
    ]);
    expect(reinsert.error).toBeUndefined();
    expect(reinsert.state.collections.orders.A1).toEqual({
      order_id: 'A1',
      status: 'recreated',
    });

    // 缺 kind ⇒ 默认 upsert（只声明 collection/keyField 即覆盖面写）
    const upsertOnly: DomainToolDef[] = [
      {
        name: 'update_order',
        mode: 'write',
        effect: { collection: 'orders', keyField: 'order_id' },
      },
    ];
    const upserted = applyDomainActions(upsertOnly, emptyDomainState(), [
      UPDATE_A,
    ]);
    expect(upserted.error).toBeUndefined();
    expect(upserted.state.collections.orders.A1).toEqual(UPDATE_A.arguments);
  });

  it('验收 25（applyDomainActions 输入不可变）：不就地改 initialState / action.arguments；外部改入参不影响已得终态', () => {
    const initialState = emptyDomainState();
    initialState.collections.orders = {
      A1: { order_id: 'A1', status: 'pending' },
    };
    const initialStateSnapshot = JSON.stringify(initialState);
    const action: DomainAction = {
      name: 'update_order',
      arguments: { order_id: 'A1', status: 'cancelled' },
    };
    const actionArgsSnapshot = JSON.stringify(action.arguments);

    const applied = applyDomainActions(TOOLS, initialState, [
      {
        name: 'update_order',
        arguments: { order_id: 'A2', status: 'shipped' },
      },
      action,
      { name: 'cancel_order', arguments: { order_id: 'A2' } },
    ]);
    expect(applied.error).toBeUndefined();
    // 入参未被就地修改
    expect(JSON.stringify(initialState)).toBe(initialStateSnapshot);
    expect(JSON.stringify(action.arguments)).toBe(actionArgsSnapshot);

    // 之后外部改入参不影响已得终态（终态是深拷贝隔离的）
    action.arguments.status = 'mutated-later';
    initialState.collections.orders.A1.status = 'mutated-later';
    expect(applied.state.collections.orders).toEqual({
      A1: { order_id: 'A1', status: 'cancelled' },
    });

    // 同输入重算 ⇒ 哈希一致（确定性）
    const again = applyDomainActions(
      TOOLS,
      {
        version: 1,
        collections: {
          orders: { A1: { order_id: 'A1', status: 'pending' } },
        },
      },
      [
        {
          name: 'update_order',
          arguments: { order_id: 'A2', status: 'shipped' },
        },
        {
          name: 'update_order',
          arguments: { order_id: 'A1', status: 'cancelled' },
        },
        { name: 'cancel_order', arguments: { order_id: 'A2' } },
      ]
    );
    expect(again.error).toBeUndefined();
    expect(stateHash(again.state)).toBe(stateHash(applied.state));
  });

  it('验收 26（主键类型边界）：数字主键按字符串规范化（含 0 合法）；纯空白主键拒绝；null/布尔/对象作主键拒绝', () => {
    // 数字主键 0 合法（不被当成 falsy），键按字符串规范化
    const zero = applyDomainActions(TOOLS, emptyDomainState(), [
      { name: 'update_order', arguments: { order_id: 0, status: 'cancelled' } },
    ]);
    expect(zero.error).toBeUndefined();
    expect(zero.state.collections.orders['0']).toEqual({
      order_id: 0,
      status: 'cancelled',
    });

    // 数字/字符串主键等价定位同一记录（删除用字符串 '0' 命中数字写入的记录）
    const removed = applyDomainActions(TOOLS, zero.state, [
      { name: 'cancel_order', arguments: { order_id: '0' } },
    ]);
    expect(removed.error).toBeUndefined();
    expect(removed.state.collections.orders).toEqual({});

    // 纯空白主键 ⇒ 拒绝
    for (const blank of ['', '   ', '\t\n']) {
      expect(
        applyDomainActions(TOOLS, emptyDomainState(), [
          { name: 'update_order', arguments: { order_id: blank, status: 'x' } },
        ]).error
      ).toMatch(/主键参数 order_id 为空/);
    }

    // null / 布尔 / 对象 / 数组作主键 ⇒ 拒绝（不猜、不字符串化）
    for (const bad of [null, true, false, { id: 1 }, ['A1']]) {
      const res = applyDomainActions(TOOLS, emptyDomainState(), [
        { name: 'update_order', arguments: { order_id: bad, status: 'x' } },
      ]);
      expect(res.error).toMatch(/缺少主键参数 order_id（要求字符串或数字）/);
      expect(res.state).toEqual(emptyDomainState());
    }
  });

  it('未声明工具 / 只读工具当写操作 / 缺主键 ⇒ 显式报错（不静默跳过）', () => {
    expect(
      applyDomainActions(TOOLS, emptyDomainState(), [
        { name: 'delete_everything', arguments: {} },
      ]).error
    ).toMatch(/未声明的领域工具/);
    expect(
      applyDomainActions(TOOLS, emptyDomainState(), [
        { name: 'get_order', arguments: { order_id: 'A1' } },
      ]).error
    ).toMatch(/只读工具/);
    expect(
      applyDomainActions(TOOLS, emptyDomainState(), [
        { name: 'update_order', arguments: { status: 'x' } },
      ]).error
    ).toMatch(/缺少主键参数 order_id/);
  });

  it('验收 9：保留键（__proto__/constructor/prototype）作主键 ⇒ 拒绝写入，状态与原型均不被污染', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const res = applyDomainActions(TOOLS, emptyDomainState(), [
        { name: 'update_order', arguments: { order_id: key, status: 'x' } },
      ]);
      expect(res.error).toMatch(/保留键/);
      expect(res.state).toEqual(emptyDomainState());
      expect(stateHash(res.state)).toBe(stateHash(emptyDomainState()));
    }
    // delete 语义同样拒绝（不能借 delete 碰原型链）
    expect(
      applyDomainActions(TOOLS, emptyDomainState(), [
        { name: 'cancel_order', arguments: { order_id: '__proto__' } },
      ]).error
    ).toMatch(/保留键/);
    expect(({} as Record<string, unknown>).status).toBeUndefined();
  });

  it('写工具未声明 effect ⇒ 判分拒绝（构造期已拦，此处覆盖运行期防御）', () => {
    const broken: DomainToolDef[] = [{ name: 'update_order', mode: 'write' }];
    expect(
      applyDomainActions(broken, emptyDomainState(), [UPDATE_A]).error
    ).toMatch(/未声明 effect/);
  });

  it('参考写操作非法 ⇒ 抛错（属题集/工具定义不一致，不是模型答错）', () => {
    expect(() =>
      expectedState(TOOLS, emptyDomainState(), [
        { name: 'no_such_tool', arguments: {} },
      ])
    ).toThrow(/未声明的领域工具/);
  });
});

describe('口径 A：重放写操作后比终态哈希', () => {
  it('终态相同即通过（顺序无关、重复同内容 upsert 不算错）', () => {
    const ok = checkReplayedState({
      defs: TOOLS,
      expectedActions: [UPDATE_A, UPDATE_B],
      actualActions: [UPDATE_B, UPDATE_A, UPDATE_A],
    });
    expect(ok.pass).toBe(true);
  });

  it('字段不一致 / 少做一条 / 多做一条 ⇒ 失败且给出哈希与集合规模', () => {
    const wrongField = checkReplayedState({
      defs: TOOLS,
      expectedActions: [UPDATE_B],
      actualActions: [
        {
          name: 'update_order',
          arguments: { order_id: 'A2', status: 'pending' },
        },
      ],
    });
    expect(wrongField.pass).toBe(false);
    expect(wrongField.reason).toMatch(/终态哈希不一致/);

    const missing = checkReplayedState({
      defs: TOOLS,
      expectedActions: [UPDATE_A, UPDATE_B],
      actualActions: [UPDATE_A],
    });
    expect(missing.pass).toBe(false);

    const extra = checkReplayedState({
      defs: TOOLS,
      expectedActions: [UPDATE_A],
      actualActions: [UPDATE_A, UPDATE_B],
    });
    expect(extra.pass).toBe(false);
  });

  it('初始状态参与计算：同一条写操作在不同初始态下终态不同', () => {
    const initial: DomainState = {
      version: 1,
      collections: { orders: { A1: { order_id: 'A1', status: 'new' } } },
    };
    const result = checkReplayedState({
      defs: TOOLS,
      expectedActions: [UPDATE_B],
      actualActions: [UPDATE_B],
      initialState: initial,
    });
    expect(result.pass).toBe(true);
  });
});

describe('口径 B：读状态文件比终态哈希（官方语义）', () => {
  it('状态文件与期望终态一致 ⇒ 通过；未动手（空状态）⇒ 失败', () => {
    const workspace = makeWorkspace();
    const file = domainStatePath(workspace);
    const expected = expectedState(TOOLS, emptyDomainState(), [
      UPDATE_A,
      UPDATE_B,
    ]);

    writeDomainState(file, expected);
    expect(
      checkStateFileHash({
        defs: TOOLS,
        expectedActions: [UPDATE_A, UPDATE_B],
        stateFile: file,
      }).pass
    ).toBe(true);

    // "只说了、没真改环境" ⇒ 官方哈希判分必须判失败（这是该口径存在的意义）
    const empty = makeWorkspace();
    const emptyResult = checkStateFileHash({
      defs: TOOLS,
      expectedActions: [UPDATE_A],
      stateFile: domainStatePath(empty),
    });
    expect(emptyResult.pass).toBe(false);
    expect(emptyResult.reason).toMatch(/终态哈希不一致/);
  });

  it('状态文件损坏 ⇒ 失败（不把解析失败当成通过）', () => {
    const workspace = makeWorkspace();
    const file = domainStatePath(workspace);
    writeDomainState(file, emptyDomainState());
    writeFileSync(file, 'not json', 'utf-8');
    const result = checkStateFileHash({
      defs: TOOLS,
      expectedActions: [UPDATE_A],
      stateFile: file,
    });
    expect(result.pass).toBe(false);
    expect(result.reason).toMatch(/状态文件不可读/);
  });

  it('验收 22（状态文件缺失边界）：期望非空且文件不存在 ⇒ 失败（不抛错、不建文件）；期望为空且缺失 ⇒ 空态即通过', () => {
    const workspace = makeWorkspace();
    const file = domainStatePath(workspace);

    // 期望非空、状态文件从未落盘 ⇒ 判失败（不抛错），且判分只读不创建文件
    const missing = checkStateFileHash({
      defs: TOOLS,
      expectedActions: [UPDATE_A],
      stateFile: file,
    });
    expect(missing.pass).toBe(false);
    expect(missing.reason).toMatch(/终态哈希不一致/);
    expect(existsSync(file)).toBe(false);

    // 期望为空（无写操作）且文件缺失 ⇒ 空态即通过
    const emptyExpected = checkStateFileHash({
      defs: TOOLS,
      expectedActions: [],
      stateFile: file,
    });
    expect(emptyExpected.pass).toBe(true);
    expect(existsSync(file)).toBe(false);

    // 非空初始态 + 无写操作：文件缺失（读到空态）≠ 初始态 ⇒ 失败（不误判为"空态通过"）
    const seeded = emptyDomainState();
    seeded.collections.orders = {
      '#W1': { order_id: '#W1', status: 'pending' },
    };
    const withInitial = checkStateFileHash({
      defs: TOOLS,
      expectedActions: [],
      stateFile: file,
      initialState: seeded,
    });
    expect(withInitial.pass).toBe(false);
    expect(withInitial.reason).toMatch(/终态哈希不一致/);
    expect(existsSync(file)).toBe(false);
  });

  it('验收 34（判分器把题集缺陷与模型失败分开）：参考动作非法 ⇒ 抛错；模型动作非法/空回复/状态文件坏 ⇒ pass:false', () => {
    const workspace = makeWorkspace();
    const file = domainStatePath(workspace);
    const illegalReference: DomainAction[] = [
      { name: 'no_such_tool', arguments: {} },
    ];

    // 参考动作引用未声明工具 = 题集/工具定义缺陷 ⇒ 抛错（不判成模型失败）
    expect(() =>
      checkReplayedState({
        defs: TOOLS,
        expectedActions: illegalReference,
        actualActions: [UPDATE_A],
      })
    ).toThrow(/未声明的领域工具/);
    expect(() =>
      checkStateFileHash({
        defs: TOOLS,
        expectedActions: illegalReference,
        stateFile: file,
      })
    ).toThrow(/未声明的领域工具/);

    // 模型动作非法 ⇒ 判失败（pass:false + 原因），不抛错
    const badActual = checkReplayedState({
      defs: TOOLS,
      expectedActions: [UPDATE_A],
      actualActions: [{ name: 'delete_everything', arguments: {} }],
    });
    expect(badActual.pass).toBe(false);
    expect(badActual.reason).toMatch(/未声明的领域工具/);

    // 模型空回复（没声明任何写操作）⇒ pass:false（模型侧失败，不是题集缺陷）
    const emptyReply = checkReplayedState({
      defs: TOOLS,
      expectedActions: [UPDATE_A],
      actualActions: [],
    });
    expect(emptyReply.pass).toBe(false);

    // 状态文件损坏 ⇒ pass:false（不抛错、不混成题集缺陷）
    writeDomainState(file, emptyDomainState());
    writeFileSync(file, 'not json', 'utf-8');
    const corrupt = checkStateFileHash({
      defs: TOOLS,
      expectedActions: [UPDATE_A],
      stateFile: file,
    });
    expect(corrupt.pass).toBe(false);
    expect(corrupt.reason).toMatch(/状态文件不可读/);
  });
});
