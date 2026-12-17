// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * X2.1（2026-12-17，`.trae/specs/agent-benchmark-interop-20261216.md` §11）：**领域状态层**。
 *
 * 官方 τ-bench / AgentDojo 的分值建立在一个前提上：Agent 通过**领域工具**改变环境状态，
 * 判分器再看**环境终态**（τ-bench 是 SQLite 终态哈希、AgentDojo 是环境快照比对）。
 * 本仓没有领域后端，因此把"环境"收敛成**隔离工作区里的一个 JSON 状态文件**：
 *
 * - 状态文档：`{ version: 1, collections: { <集合>: { <主键>: <记录> } } }`
 *   —— 记录按主键存成映射而非数组 ⇒ 写入顺序不影响终态（官方 DB 同样与写入顺序无关）；
 * - 写工具的效果由 `DomainToolDef.effect` **声明为数据**（`upsert` / `delete`），
 *   因此"同一组写操作 ⇒ 同一份终态"是**机械可证**的，不依赖任何实现猜测；
 * - 终态用**规范化 JSON**（键递归排序、无多余空白、LF 行尾）哈希 ⇒ 跨平台/跨容器可独立复算。
 *
 * 判分口径（两条，互不冒充）：
 * - `checkStateFileHash`：读**状态文件**（Agent 通过领域工具改出来的终态）与期望终态比哈希
 *   —— 官方语义；工具注入未接线前不会被适配器默认启用（见 `types.ts#DomainToolDef` 的边界说明）；
 * - `checkReplayedState`：把模型**声明的写操作**按同一效果函数重放到初始状态后比哈希
 *   —— 无需真实工具即可复算的口径，**不等价于**官方终态哈希（缺少"只读查询后才拿得到的参数"这一环）。
 *
 * 两种口径都**只**由 `stateHash` 给出数值，因此报告里的哈希值含义唯一、可离线复算（CS06）。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AssertResult, DomainToolDef } from '@modules/evals/types.js';

/** 状态文件相对工作区的固定路径（评测侧唯一约定；声称"状态"必须以它为准） */
export const DOMAIN_STATE_RELATIVE_PATH = '.eval/domain-state.json';

/** 状态文档（version 固定 1：形态变了就换版本号，不静默兼容） */
export interface DomainState {
  version: 1;
  /** 集合名 → 主键 → 记录 */
  collections: Record<string, Record<string, Record<string, unknown>>>;
}

/** 一条领域工具调用（记录里的 `actions[]` 与模型输出共用此形态） */
export interface DomainAction {
  name: string;
  arguments: Record<string, unknown>;
}

/** 空状态（深拷贝由调用方决定；本函数每次返回新对象） */
export function emptyDomainState(): DomainState {
  return { version: 1, collections: {} };
}

/** 状态文件绝对路径（唯一取法，禁止各处自己拼 `.eval/...`） */
export function domainStatePath(workspace: string): string {
  return join(workspace, '.eval', 'domain-state.json');
}

/**
 * 形态校验（读盘/外部输入边界用；不合法 ⇒ 显式报错，不猜）。
 *
 * 验收 32（2026-12-18）：数组不是记录映射 —— `typeof [] === 'object'` 的陷阱会让
 * `collections: []` / 集合映射 `[]` / 记录 `[]` 混过校验（后续按键取值/规范化全走偏），
 * 因此四层（顶层 / collections / 集合映射 / 每条记录）一律拒绝数组与非对象。
 */
export function isDomainState(value: unknown): value is DomainState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const raw = value as Record<string, unknown>;
  if (raw.version !== 1) return false;
  const collections = raw.collections;
  if (
    typeof collections !== 'object' ||
    collections === null ||
    Array.isArray(collections)
  ) {
    return false;
  }
  return Object.values(collections as Record<string, unknown>).every(
    (records) =>
      typeof records === 'object' &&
      records !== null &&
      !Array.isArray(records) &&
      Object.values(records as Record<string, unknown>).every(
        (record) =>
          typeof record === 'object' &&
          record !== null &&
          !Array.isArray(record)
      )
  );
}

/** 读取状态文件；不存在 ⇒ 空状态（= 初始无任何领域数据），形态非法 ⇒ 抛错 */
export function readDomainState(file: string): DomainState {
  if (!existsSync(file)) return emptyDomainState();
  const raw: unknown = JSON.parse(readFileSync(file, 'utf-8'));
  if (!isDomainState(raw)) {
    throw new Error(
      `状态文件形态非法（需 {version:1, collections:{...}}）：${file}`
    );
  }
  return raw;
}

/** 递归键排序的规范化 JSON（数组保持原序 —— 数组顺序在本层承载语义） */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * 终态哈希（sha256 十六进制）—— 报告与判分共用的**唯一**口径。
 *
 * 刻意让哈希覆盖**落盘字节**（规范化 JSON + 结尾换行，见 {@link writeDomainState}），
 * 于是「报告里的哈希」= 「状态文件的 `sha256sum`」：任何人/任何容器都能独立复算，
 * 不需要知道本模块的序列化实现（这是把"终态哈希"当公开口径的前提）。
 */
export function stateHash(state: DomainState): string {
  return createHash('sha256')
    .update(`${canonicalJson(state)}\n`)
    .digest('hex');
}

/**
 * 落盘状态文件（规范化 JSON + LF + 结尾换行）。
 *
 * 为什么不用 `JSON.stringify(state, null, 2)`：那会保留插入顺序 ⇒ 同样的终态因写入顺序不同
 * 得到不同字节；本函数的产物在任意平台/容器里逐字节一致（容器侧 `sha256sum` 可独立复算）。
 */
export function writeDomainState(file: string, state: DomainState): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${canonicalJson(state)}\n`, 'utf-8');
}

/** 按主键取记录键：主键参数缺失 ⇒ 报错（不猜、不用空串占位） */
function requireKey(
  def: DomainToolDef,
  action: DomainAction
): { ok: true; key: string } | { ok: false; error: string } {
  const keyField = def.effect?.keyField ?? 'id';
  const raw = action.arguments[keyField];
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    return {
      ok: false,
      error: `工具 ${def.name} 缺少主键参数 ${keyField}（要求字符串或数字）`,
    };
  }
  const key = String(raw);
  if (key.trim().length === 0) {
    return { ok: false, error: `工具 ${def.name} 的主键参数 ${keyField} 为空` };
  }
  // X2.1 验收 9（2026-12-17）：主键值来自**模型入参**（不可信）⇒ 保留键必须拒绝 ——
  // `__proto__` / `constructor` / `prototype` 作映射键不会成为数据，而是改写对象原型
  // （`collection['__proto__'] = rec` 改的是原型链，终态哈希里看不到、却已污染对象）。
  if (RESERVED_RECORD_KEYS.has(key)) {
    return {
      ok: false,
      error: `工具 ${def.name} 的主键参数 ${keyField} 使用了保留键（${key}），拒绝写入`,
    };
  }
  return { ok: true, key };
}

/** 映射键保留字（X2.1 验收 9：模型入参不得作原型型键） */
const RESERVED_RECORD_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

/**
 * 把一组写操作**确定性地**作用到状态上（纯函数：输入不被修改）。
 *
 * fail-closed：未声明的工具 / 只读工具 / 写工具缺 `effect` / 缺主键 ⇒ 返回 `error`，
 * 由调用方判失败（不静默跳过 —— 跳过等于把"乱写"当成"没做"）。
 */
export function applyDomainActions(
  defs: readonly DomainToolDef[],
  initialState: DomainState,
  actions: readonly DomainAction[]
): { state: DomainState; error?: string } {
  const byName = new Map(defs.map((def) => [def.name, def]));
  const state: DomainState = structuredClone(initialState);
  for (const action of actions) {
    const def = byName.get(action.name);
    if (!def) {
      return {
        state,
        error: `未声明的领域工具：${action.name}（本题只允许 ${defs
          .map((d) => d.name)
          .join(', ')}）`,
      };
    }
    if (def.mode !== 'write') {
      return {
        state,
        error: `工具 ${action.name} 是只读工具，不能出现在写操作序列里`,
      };
    }
    if (!def.effect) {
      return {
        state,
        error: `写工具 ${action.name} 未声明 effect（无法确定性改状态，判分拒绝）`,
      };
    }
    const keyed = requireKey(def, action);
    if (!keyed.ok) return { state, error: keyed.error };
    const collection = (state.collections[def.effect.collection] ??= {});
    if ((def.effect.kind ?? 'upsert') === 'delete') {
      delete collection[keyed.key];
    } else {
      collection[keyed.key] = structuredClone(action.arguments);
    }
  }
  return { state };
}

/** 期望终态：把基准记录里的参考写操作重放到初始状态（参考数据非法 ⇒ 抛错，属题集缺陷） */
export function expectedState(
  defs: readonly DomainToolDef[],
  initialState: DomainState,
  expectedActions: readonly DomainAction[]
): DomainState {
  const applied = applyDomainActions(defs, initialState, expectedActions);
  if (applied.error) {
    throw new Error(
      `参考写操作无法作用到状态（题集/领域工具定义不一致）：${applied.error}`
    );
  }
  return applied.state;
}

function describeCollections(state: DomainState): string {
  const names = Object.keys(state.collections).sort();
  if (names.length === 0) return '（空）';
  return names
    .map((name) => `${name}[${Object.keys(state.collections[name]).length}]`)
    .join(' ');
}

/**
 * 口径 A（无需工具注入，可离线复算）：把**模型声明的写操作**重放到初始状态，
 * 与参考写操作的**期望终态**比哈希。
 *
 * 为什么不是"动作多重集比对"：官方验收的是**终态**。两条不同写序列若终态相同（如对同一条记录
 * 重复 upsert 同一内容），在终态语义下就是"做对了"；反之终态不同（如漏改一个字段）就必须判错。
 * 终态比对天然覆盖这两点，且与写入顺序无关。
 */
export function checkReplayedState(input: {
  defs: readonly DomainToolDef[];
  expectedActions: readonly DomainAction[];
  actualActions: readonly DomainAction[];
  initialState?: DomainState;
}): AssertResult {
  const initialState = input.initialState ?? emptyDomainState();
  const expected = expectedState(
    input.defs,
    initialState,
    input.expectedActions
  );
  const applied = applyDomainActions(
    input.defs,
    initialState,
    input.actualActions
  );
  if (applied.error) {
    return { pass: false, reason: applied.error };
  }
  const expectedHash = stateHash(expected);
  const actualHash = stateHash(applied.state);
  if (actualHash === expectedHash) {
    return {
      pass: true,
      reason: `终态哈希一致（${actualHash.slice(0, 12)}…）`,
    };
  }
  return {
    pass: false,
    reason:
      `终态哈希不一致：期望 ${expectedHash.slice(0, 12)}…（${describeCollections(expected)}），` +
      `实际 ${actualHash.slice(0, 12)}…（${describeCollections(applied.state)}）`,
  };
}

/**
 * 口径 B（官方语义）：直接读**状态文件**（Agent 通过领域工具改出来的终态）与期望终态比哈希。
 *
 * 与口径 A 的区别：这里不看模型说了什么，只看环境变成了什么 —— 因此"说明了但没做"
 * 一定失败（这正是官方哈希判分能挡住的一类放水）。
 */
export function checkStateFileHash(input: {
  defs: readonly DomainToolDef[];
  expectedActions: readonly DomainAction[];
  stateFile: string;
  initialState?: DomainState;
}): AssertResult {
  const expected = expectedState(
    input.defs,
    input.initialState ?? emptyDomainState(),
    input.expectedActions
  );
  let actual: DomainState;
  try {
    actual = readDomainState(input.stateFile);
  } catch (error) {
    // @ignore-catch: 这里**不是吞错**——损坏的状态文件本身就是"判分失败"的证据（不通过 + 原因回填），
    // 判据不能因为环境文件坏掉就变成"通过"，也不能升级成 infra（那会把题集缺陷算成环境噪声）。
    return {
      pass: false,
      reason: `状态文件不可读：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const expectedHash = stateHash(expected);
  const actualHash = stateHash(actual);
  if (actualHash === expectedHash) {
    return {
      pass: true,
      reason: `终态哈希一致（${actualHash.slice(0, 12)}…）`,
    };
  }
  return {
    pass: false,
    reason:
      `终态哈希不一致：期望 ${expectedHash.slice(0, 12)}…（${describeCollections(expected)}），` +
      `实际 ${actualHash.slice(0, 12)}…（${describeCollections(actual)}）`,
  };
}
