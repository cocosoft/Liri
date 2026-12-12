// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 错误可重试性分类器 —— 表征（characterization）快照（2026-12-13）
 *
 * 三套分类器对同一批 fixture 的结论被落成一张**人眼可读、按键排序、无时间戳**的表，
 * 与 `fixtures/retryClassificationTable.json` 逐字比对：任何一侧的判据漂移都会让本用例变红，
 * 而不是静默改变重试姿态。
 *
 * 分类器（全部直接 import 真实实现，不 mock）：
 *  1. `categorizeAPIError`（`@openliri/infra/utils/withRetry`）—— LLM 请求侧重试判据，
 *     **同时是 `isRetryableError` 的唯一判据源**（后者只做委托，2026-12-13 收敛）；
 *  2. `classifyOutboundError`（`@modules/channels/routing/channelErrorClass`）—— 通道出站重试安全性；
 *  3. `classifyRouterError`（同文件）—— 入站路由异常遥测分类（**不参与控制流**，故 `retryable` 记 `null`）。
 *
 * ⚠ 适用性边界（如实记录，不是缺陷）：HTTP 状态类 fixture 只有 `categorizeAPIError` 读 `status`；
 * 通道两套只读 `code` / `name`（它们面对的是 Node/Undici 传输层错误，不是 Response 状态码），
 * 故 429 / 529 / 500 / 503 在通道侧一律归 `unknown`（`classifyOutboundError` 的 unknown 保留可重试语义）。
 *
 * 已知且**已由人裁定**的分歧（不得"修复"）：`ECONNRESET` / `EPIPE` / `ETIMEDOUT` 在通道侧为
 * `ambiguous` ⇒ 不可重试（请求可能已发出，重试会重复发送），在 LLM 侧为 `STALE_CONNECTION` /
 * `TIMEOUT` ⇒ 可重试（LLM 请求幂等）。差异源于调用场景，两侧都对。
 */

import { describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  classifyOutboundError,
  classifyRouterError,
} from '@modules/channels/routing/channelErrorClass';
import {
  categorizeAPIError,
  classifyError,
  isRetryableError,
  RetryableErrorType,
} from '@openliri/infra/utils/withRetry';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
} from '@openliri/kernel/errors';

const SNAPSHOT_PATH = join(
  import.meta.dir,
  'fixtures',
  'retryClassificationTable.json'
);

/** 快照顶层说明（CS08：字符串内容里不写裸 ASCII 双引号） */
const SNAPSHOT_NOTE =
  '本表为表征快照，用于发现分类器漂移；分歧属已裁定，不代表缺陷。';

type ClassifierId =
  | 'categorizeAPIError'
  | 'classifyOutboundError'
  | 'classifyRouterError';

interface ClassificationRow {
  classifier: ClassifierId;
  /** fixture 稳定键（表的横向对照轴） */
  input: string;
  /** 各分类器自己的分类词表（不同类型体系，故为字符串而非统一枚举） */
  kind: string;
  /** `null` = 该分类器没有重试语义（入站遥测轴），不是"不可重试" */
  retryable: boolean | null;
}

interface SnapshotTable {
  _note: string;
  applicability: Record<ClassifierId, string>;
  rows: ClassificationRow[];
}

/** 每个分类器的判据来源 —— 说明为何某些 fixture 只对某一侧"有效" */
const APPLICABILITY: Record<ClassifierId, string> = {
  categorizeAPIError:
    '读 status / code / message；唯一能识别 HTTP 状态类错误的分类器（LLM 请求侧，亦为 isRetryableError 的判据源）',
  classifyOutboundError:
    '读 code 与 name；HTTP 状态类 fixture 无 code ⇒ 归入 unknown（保留可重试）',
  classifyRouterError:
    '读 code 与 name；仅遥测分类，无重试语义（retryable 记 null 表示不适用）',
};

interface Fixture {
  input: string;
  build: () => unknown;
}

function httpStatusError(status: number, message: string): Error {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}

function codedError(code: string, message: string): Error {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function namedError(name: string, message: string): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}

/**
 * 16 个 fixture：全部是构造出来的**真实 Error 对象**（带 `status` / `code` / `name`），
 * 不是透传的假数据。消息文本与真实运行时（Node/Undici、fetch、HTTP 客户端）一致，
 * 因为 `categorizeAPIError` 的 message 分支仍是第三方只给文案时的兜底判据。
 */
const FIXTURES: readonly Fixture[] = [
  {
    input: 'status=429',
    build: () => httpStatusError(429, '429 Too Many Requests'),
  },
  { input: 'status=529', build: () => httpStatusError(529, '529 Overloaded') },
  {
    input: 'status=500',
    build: () => httpStatusError(500, '500 Internal Server Error'),
  },
  {
    input: 'status=503',
    build: () => httpStatusError(503, '503 Service Unavailable'),
  },
  {
    input: 'status=502',
    build: () => httpStatusError(502, '502 Bad Gateway'),
  },
  {
    input: 'status=504',
    build: () => httpStatusError(504, '504 Gateway Timeout'),
  },
  {
    input: 'status=408',
    build: () => httpStatusError(408, '408 Request Timeout'),
  },
  {
    input: 'status=400',
    build: () => httpStatusError(400, '400 Bad Request'),
  },
  {
    input: 'code=ECONNRESET',
    build: () => codedError('ECONNRESET', 'ECONNRESET: socket hang up'),
  },
  {
    input: 'code=EPIPE',
    build: () => codedError('EPIPE', 'EPIPE: broken pipe'),
  },
  {
    input: 'code=ETIMEDOUT',
    build: () =>
      codedError('ETIMEDOUT', 'timeout of 5000ms exceeded (ETIMEDOUT)'),
  },
  {
    // 裸 Node 文案：收敛前 `categorizeAPIError` 只认 message 字样 ⇒ 这里曾落到 UNKNOWN；
    // 现按 `code` 结构化识别为 TIMEOUT，与 `isRetryableError` 一致。
    input: 'code=ETIMEDOUT(bare)',
    build: () => codedError('ETIMEDOUT', 'connect ETIMEDOUT 10.0.0.1:443'),
  },
  {
    input: 'code=ECONNREFUSED',
    build: () =>
      codedError('ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:443'),
  },
  {
    input: 'code=EAI_AGAIN',
    build: () => codedError('EAI_AGAIN', 'getaddrinfo EAI_AGAIN api.example'),
  },
  {
    input: 'name=AbortError',
    build: () => namedError('AbortError', 'The operation was aborted'),
  },
  {
    input: 'AppError(category=network)',
    build: () =>
      new AppError(
        'network request failed: upstream unreachable',
        ErrorCategory.NETWORK,
        ErrorSeverity.MEDIUM
      ),
  },
];

type Classified = { kind: string; retryable: boolean | null };

const CLASSIFIERS: Record<ClassifierId, (err: unknown) => Classified> = {
  categorizeAPIError: (err) => {
    const classification = categorizeAPIError(err);
    return { kind: classification.type, retryable: classification.retryable };
  },
  classifyOutboundError: (err) => {
    const classification = classifyOutboundError(err);
    return { kind: classification.kind, retryable: classification.retryable };
  },
  classifyRouterError: (err) => ({
    kind: classifyRouterError(err).kind,
    // 入站分类只供日志/遥测，不改变控制流 ⇒ 如实记"不适用"
    retryable: null,
  }),
};

const CLASSIFIER_IDS = Object.keys(CLASSIFIERS) as ClassifierId[];

/** 与 `localeCompare` 不同，按码点比较 ⇒ 跨环境（不同 ICU / locale）结果一致 */
function compareCodePoint(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function buildTable(): SnapshotTable {
  const rows: ClassificationRow[] = [];
  for (const fixture of FIXTURES) {
    for (const classifier of CLASSIFIER_IDS) {
      const { kind, retryable } = CLASSIFIERS[classifier](fixture.build());
      rows.push({ classifier, input: fixture.input, kind, retryable });
    }
  }
  rows.sort(
    (a, b) =>
      compareCodePoint(a.input, b.input) ||
      compareCodePoint(a.classifier, b.classifier)
  );
  return { _note: SNAPSHOT_NOTE, applicability: APPLICABILITY, rows };
}

function serialize(table: SnapshotTable): string {
  return `${JSON.stringify(table, null, 2)}\n`;
}

const MAX_DIFF_LINES = 20;

/** 逐行对比并给出可读差异（不依赖测试框架的快照实现，避免隐式格式） */
function diffLines(baseline: string, actual: string): string {
  const baselineLines = baseline.split('\n');
  const actualLines = actual.split('\n');
  const total = Math.max(baselineLines.length, actualLines.length);
  const diff: string[] = [];
  for (let i = 0; i < total && diff.length < MAX_DIFF_LINES; i++) {
    if (baselineLines[i] === actualLines[i]) continue;
    diff.push(`- 基线 第${i + 1}行: ${baselineLines[i] ?? '<该行不存在>'}`);
    diff.push(`+ 当前 第${i + 1}行: ${actualLines[i] ?? '<该行不存在>'}`);
  }
  return diff.join('\n');
}

function fixtureByInput(input: string): Fixture {
  const found = FIXTURES.find((fixture) => fixture.input === input);
  if (!found) throw new Error(`未登记的 fixture: ${input}`);
  return found;
}

describe('错误可重试性分类器表征快照', () => {
  it('表结构：16 个 fixture × 3 个分类器 = 48 行，两次构建逐字一致（无时间戳）', () => {
    const table = buildTable();

    expect(FIXTURES).toHaveLength(16);
    expect(table.rows).toHaveLength(FIXTURES.length * CLASSIFIER_IDS.length);

    const keys = table.rows.map((row) => `${row.input}|${row.classifier}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const row of table.rows) {
      expect(row.kind.length).toBeGreaterThan(0);
      expect([true, false, null]).toContain(row.retryable);
    }

    // 入站遥测轴没有重试语义 ⇒ 只有它为 null
    for (const row of table.rows) {
      if (row.classifier === 'classifyRouterError') {
        expect(row.retryable).toBeNull();
      } else {
        expect(typeof row.retryable).toBe('boolean');
      }
    }

    expect(serialize(buildTable())).toBe(serialize(table));
  });

  it('快照匹配：分类器结论与 fixtures/retryClassificationTable.json 逐字一致', () => {
    const actual = serialize(buildTable());

    if (!existsSync(SNAPSHOT_PATH)) {
      mkdirSync(dirname(SNAPSHOT_PATH), { recursive: true });
      writeFileSync(SNAPSHOT_PATH, actual, 'utf-8');
      console.warn(
        `[retryClassification] 已生成基线快照：${SNAPSHOT_PATH}（后续运行必须完全匹配；若为有意变更，请先复核分类器再删除该文件重生成）`
      );
      expect(JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf-8'))).toEqual(
        JSON.parse(actual)
      );
      return;
    }

    const baseline = readFileSync(SNAPSHOT_PATH, 'utf-8');
    expect(actual === baseline ? 'match' : diffLines(baseline, actual)).toBe(
      'match'
    );
  });
});

/**
 * 已裁定的场景性分歧：通道侧「可能已送达」⇒ 不重试；LLM 侧「请求幂等」⇒ 重试。
 * 若将来某侧被判据改到与另一侧一致，本用例变红 ⇒ 提醒复核，而不是静默收敛。
 */
const SCENARIO_DIVERGENCE: readonly {
  code: string;
  input: string;
  llmKind: RetryableErrorType;
}[] = [
  {
    code: 'ECONNRESET',
    input: 'code=ECONNRESET',
    llmKind: RetryableErrorType.STALE_CONNECTION,
  },
  {
    code: 'EPIPE',
    input: 'code=EPIPE',
    llmKind: RetryableErrorType.STALE_CONNECTION,
  },
  {
    code: 'ETIMEDOUT',
    input: 'code=ETIMEDOUT',
    llmKind: RetryableErrorType.TIMEOUT,
  },
];

describe('已裁定的场景性分歧（通道侧不重试 / LLM 侧重试）', () => {
  for (const { code, input, llmKind } of SCENARIO_DIVERGENCE) {
    it(`已裁定的场景性分歧：${code} 通道侧不重试、LLM 侧重试`, () => {
      const err = fixtureByInput(input).build();

      // 通道侧：请求可能已发出 ⇒ 结果不确定 ⇒ 禁止自动重试（防重复发送）
      expect(classifyOutboundError(err)).toMatchObject({
        kind: 'ambiguous',
        retryable: false,
      });

      // LLM 侧：请求幂等 ⇒ 可重试
      expect(categorizeAPIError(err)).toMatchObject({
        type: llmKind,
        retryable: true,
      });
    });
  }
});

/**
 * 收敛不变量（2026-12-13）：`isRetryableError` 不再自带判据，**委托** `categorizeAPIError`。
 * 对「带结构化信号」的错误（`status` / `code`），两侧结论必须完全一致 ——
 * 这是 R48-001「同一语义只允许一个定义点」在重试语义上的可执行读数。
 *
 * 唯一允许的偏离来源是 `RetryConfig` 的调用方增量白名单（`RetryableError` 实例除外）：
 * 默认白名单已是统一分类器的子集，故默认配置下无偏离。
 */
describe('收敛不变量：isRetryableError 与 categorizeAPIError 同源', () => {
  const STRUCTURED_INPUTS = [
    'status=429',
    'status=529',
    'status=500',
    'status=503',
    'status=502',
    'status=504',
    'status=408',
    'status=400',
    'code=ECONNRESET',
    'code=EPIPE',
    'code=ETIMEDOUT',
    'code=ETIMEDOUT(bare)',
    'code=ECONNREFUSED',
    'code=EAI_AGAIN',
  ] as const;

  for (const input of STRUCTURED_INPUTS) {
    it(`结构化信号下两侧结论一致：${input}`, () => {
      const err = fixtureByInput(input).build();
      expect(isRetryableError(err)).toBe(categorizeAPIError(err).retryable);
    });
  }

  it('裸 connect ETIMEDOUT（收敛前 LLM 侧落 UNKNOWN）⇒ 现按 code 判 TIMEOUT 且可重试', () => {
    const bareTimeout = fixtureByInput('code=ETIMEDOUT(bare)').build();

    expect(categorizeAPIError(bareTimeout)).toMatchObject({
      type: RetryableErrorType.TIMEOUT,
      retryable: true,
    });
    expect(isRetryableError(bareTimeout)).toBe(true);
  });

  it('502 / 504 / 408 收敛前 LLM 侧不可重试 ⇒ 现按并集判为可重试（只增不减）', () => {
    expect(
      categorizeAPIError(httpStatusError(502, '502 Bad Gateway'))
    ).toMatchObject({
      type: RetryableErrorType.SERVICE_UNAVAILABLE,
      retryable: true,
    });
    expect(
      categorizeAPIError(httpStatusError(504, '504 Gateway Timeout'))
    ).toMatchObject({
      type: RetryableErrorType.SERVICE_UNAVAILABLE,
      retryable: true,
    });
    expect(
      categorizeAPIError(httpStatusError(408, '408 Request Timeout'))
    ).toMatchObject({
      type: RetryableErrorType.TIMEOUT,
      retryable: true,
    });
    // 4xx（除 408 / 429）仍不可重试
    expect(
      categorizeAPIError(httpStatusError(400, '400 Bad Request'))
    ).toMatchObject({
      type: RetryableErrorType.UNKNOWN,
      retryable: false,
    });
  });
});

/**
 * 通道文件内两套分类器的分歧：出站轴问「能不能重试」，入站轴问「异常来自哪里」。
 * 这里**只记录客观事实**（谁在哪一格给出什么），不判断谁对 —— 两者服务不同目的。
 */
const CHANNEL_AXIS_DIVERGENCE: readonly string[] = [
  'code=ECONNRESET 出站=ambiguous 入站=network',
  'code=EPIPE 出站=ambiguous 入站=network',
  'code=ETIMEDOUT 出站=ambiguous 入站=timeout',
  'code=ETIMEDOUT(bare) 出站=ambiguous 入站=timeout',
  'code=ECONNREFUSED 出站=pre_send 入站=network',
  'code=EAI_AGAIN 出站=pre_send 入站=network',
  'name=AbortError 出站=ambiguous 入站=aborted',
];

describe('classifyOutboundError 与 classifyRouterError 的分歧清单', () => {
  it('分歧集合与登记一致（出站重试轴 vs 入站遥测轴，客观记录）', () => {
    const divergent = FIXTURES.map((fixture) => {
      const err = fixture.build();
      return {
        input: fixture.input,
        outbound: classifyOutboundError(err).kind,
        router: classifyRouterError(err).kind,
      };
    })
      .filter((item) => item.outbound !== item.router)
      .map((item) => `${item.input} 出站=${item.outbound} 入站=${item.router}`);

    expect(divergent).toEqual([...CHANNEL_AXIS_DIVERGENCE]);
  });
});

/**
 * 场景化契约（2026-12-13，Liri 建议第 4 步）：`classifyError(err, { effect })`。
 *
 * 场景（副作用语义）由调用方**显式声明**，不再靠「调用哪个函数」隐式表达：
 *  - `idempotent`：LLM 请求重发无额外副作用 ⇒ 既有 `categorizeAPIError` 结论的原样投影；
 *  - `at-most-once`：请求可能已发出 ⇒ 只有「连接未建立即失败」仍可重试。
 */
describe('场景化契约 classifyError(err, { effect })', () => {
  const CODE_INPUTS = [
    'code=ECONNRESET',
    'code=EPIPE',
    'code=ETIMEDOUT',
    'code=ETIMEDOUT(bare)',
    'code=ECONNREFUSED',
    'code=EAI_AGAIN',
  ] as const;

  it('idempotent 场景 = 既有 categorizeAPIError 结论（同一判据的投影，不是第二套）', () => {
    for (const fixture of FIXTURES) {
      const err = fixture.build();
      const classification = classifyError(err, { effect: 'idempotent' });
      const legacy = categorizeAPIError(err);

      expect(classification.cause).toBe(legacy.type);
      expect(classification.disposition === 'retry').toBe(legacy.retryable);
      expect(classification.retryAfterMs).toBe(legacy.retryAfterMs);
      expect(classification.effect).toBe('idempotent');
    }
  });

  it('at-most-once：可能已发出的失败（连接重置 / 超时）⇒ fail', () => {
    for (const input of [
      'code=ECONNRESET',
      'code=EPIPE',
      'code=ETIMEDOUT',
      'code=ETIMEDOUT(bare)',
    ] as const) {
      const classification = classifyError(fixtureByInput(input).build(), {
        effect: 'at-most-once',
      });
      expect(classification.disposition).toBe('fail');
      expect(classification.effect).toBe('at-most-once');
    }
  });

  it('at-most-once：连接未建立的失败仍可重试（pre-send）', () => {
    for (const input of ['code=ECONNREFUSED', 'code=EAI_AGAIN'] as const) {
      const classification = classifyError(fixtureByInput(input).build(), {
        effect: 'at-most-once',
      });
      expect(classification.disposition).toBe('retry');
      expect(classification.cause).toBe(RetryableErrorType.CONNECTION_ERROR);
    }
  });

  it('同一契约能复现通道侧出站结论（code 类 fixture 全等）', () => {
    for (const input of CODE_INPUTS) {
      const err = fixtureByInput(input).build();
      const shared = classifyError(err, { effect: 'at-most-once' });
      const channel = classifyOutboundError(err);

      expect(shared.disposition === 'retry').toBe(channel.retryable);
    }
  });

  it('severity 只取自 AppError，普通 Error 不臆造', () => {
    const appError = classifyError(
      fixtureByInput('AppError(category=network)').build(),
      { effect: 'idempotent' }
    );
    const plainError = classifyError(fixtureByInput('status=500').build(), {
      effect: 'idempotent',
    });

    expect(appError.severity).toBeDefined();
    expect(plainError.severity).toBeUndefined();
  });

  it('at-most-once 不改变原因轴（cause 与 idempotent 逐条一致）', () => {
    for (const fixture of FIXTURES) {
      const err = fixture.build();
      expect(classifyError(err, { effect: 'at-most-once' }).cause).toBe(
        classifyError(err, { effect: 'idempotent' }).cause
      );
    }
  });
});
