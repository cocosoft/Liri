// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * BFCL / GAIA 基准适配器回归（2026-12-16）：
 * 记录形态解析、manifest 加载贯通、确定性判分与 fail-closed。
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import {
  BENCHMARK_MANIFEST_SCHEMA_VERSION,
  type BenchmarkSourceContext,
} from '@modules/evals/benchmarks/contract';
import { loadBenchmarkTasks } from '@modules/evals/benchmarks/manifest';
import {
  bfclAdapter,
  checkBfclAnswer,
} from '@modules/evals/benchmarks/adapters/bfcl';
import {
  gaiaAdapter,
  scoreGaiaAnswer,
} from '@modules/evals/benchmarks/adapters/gaia';
import {
  checkTauBenchActions,
  createTauBenchAdapter,
  tauBenchAdapter,
} from '@modules/evals/benchmarks/adapters/tau-bench';
import type { EvalContext } from '@modules/evals/types';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeManifestFixture(options: {
  benchmark: string;
  adapter: string;
  scoringStandard: string;
  records: unknown[];
}): string {
  const dir = mkdtempSync(join(tmpdir(), 'eval-adapter-'));
  tempDirs.push(dir);
  const recordsText =
    options.records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  const sha256 = createHash('sha256').update(recordsText).digest('hex');
  writeFileSync(join(dir, 'records.jsonl'), recordsText, 'utf-8');
  const manifest = {
    schemaVersion: BENCHMARK_MANIFEST_SCHEMA_VERSION,
    benchmark: options.benchmark,
    version: 'v1.0',
    split: 'test',
    license: 'TEST-LICENSE',
    sourceUrl: 'https://example.invalid/benchmark',
    revision: 'rev-1',
    recordsFile: 'records.jsonl',
    sha256,
    recordCount: options.records.length,
    scoringStandard: options.scoringStandard,
    adapter: options.adapter,
  };
  const manifestPath = join(dir, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf-8');
  return manifestPath;
}

function ctx(finalText: string): EvalContext {
  return {
    workspace: '/tmp/w',
    home: '/tmp/h',
    dataDir: '/tmp/d',
    finalText,
    toolCalls: [],
    sessionId: 's1',
    model: 'unit-model',
  };
}

describe('BFCL 适配器', () => {
  const weatherRecord = {
    id: 'simple_python_0',
    question: [[{ role: 'user', content: 'What is the weather in Paris?' }]],
    function: [
      {
        name: 'get_weather',
        description: 'Get weather by city',
        parameters: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
        },
      },
    ],
    ground_truth: [{ get_weather: { city: ['Paris', 'paris'] } }],
  };

  it('经 manifest 加载：提示含函数定义与对话，产出带 source 的任务', async () => {
    const manifestPath = writeManifestFixture({
      benchmark: 'bfcl-v3',
      adapter: 'bfcl',
      scoringStandard: 'bfcl-ast-match',
      records: [weatherRecord],
    });
    const loaded = await loadBenchmarkTasks({
      manifestPath,
      adapter: bfclAdapter,
    });
    expect(loaded.tasks).toHaveLength(1);
    const task = loaded.tasks[0];
    expect(task.source).toMatchObject({
      benchmark: 'bfcl-v3',
      instanceId: 'simple_python_0',
      scoringStandard: 'bfcl-ast-match',
    });
    const promptText = task.prompt('/workspace');
    expect(promptText).toContain('get_weather');
    expect(promptText).toContain('What is the weather in Paris?');
  });

  it('经典可接受值列表：正确参数通过、错误参数/数量不符失败', async () => {
    const ok = checkBfclAnswer(
      '[{"name":"get_weather","arguments":{"city":"Paris"}}]',
      weatherRecord,
      'simple_python_0'
    );
    expect(ok.pass).toBe(true);

    const fenced = checkBfclAnswer(
      '```json\n[{"name":"get_weather","arguments":{"city":"paris"}}]\n```',
      weatherRecord,
      'simple_python_0'
    );
    expect(fenced.pass).toBe(true);

    const wrong = checkBfclAnswer(
      '[{"name":"get_weather","arguments":{"city":"Tokyo"}}]',
      weatherRecord,
      'simple_python_0'
    );
    expect(wrong.pass).toBe(false);
    expect(wrong.reason).toContain('未匹配到期望调用');

    const noJson = checkBfclAnswer('I would call get_weather', weatherRecord);
    expect(noJson.pass).toBe(false);
    expect(noJson.reason).toContain('JSON');
  });

  it('irrelevance（空 ground_truth）与并行调用（顺序无关）', () => {
    const irrelevant = {
      id: 'irrelevance_0',
      question: '你好',
      function: [{ name: 'get_time', description: '', parameters: {} }],
      ground_truth: [],
    };
    expect(checkBfclAnswer('[]', irrelevant, 'irrelevance_0').pass).toBe(true);
    expect(
      checkBfclAnswer(
        '[{"name":"get_time","arguments":{}}]',
        irrelevant,
        'irrelevance_0'
      ).pass
    ).toBe(false);

    const parallel = {
      id: 'parallel_0',
      question: 'a and b',
      functions: [
        { name: 'a', description: '', parameters: {} },
        { name: 'b', description: '', parameters: {} },
      ],
      ground_truth: [
        { name: 'a', arguments: { x: [1, 2] } },
        { name: 'b', arguments: { y: true } },
      ],
    };
    expect(
      checkBfclAnswer(
        '[{"name":"b","arguments":{"y":true}},{"name":"a","arguments":{"x":[1,2]}}]',
        parallel,
        'parallel_0'
      ).pass
    ).toBe(true);
  });

  it('缺函数定义 / 缺 ground_truth ⇒ 显式抛错（不静默跳过）', () => {
    const source: BenchmarkSourceContext = {
      benchmark: 'bfcl-v3',
      version: 'v1.0',
      split: 'test',
      license: 'TEST',
      scoringStandard: 'bfcl-ast-match',
    };
    expect(() =>
      bfclAdapter.toTasks(
        [{ id: 'x', question: 'q', ground_truth: [] }],
        source
      )
    ).toThrow('缺少 function/functions');
    expect(() =>
      bfclAdapter.toTasks(
        [{ id: 'x', question: 'q', function: [{ name: 'f' }] }],
        source
      )
    ).toThrow('缺少 ground_truth');
  });
});

describe('GAIA 适配器', () => {
  const records = [
    {
      task_id: 'g1',
      Question: 'Which is the capital of France?',
      'Final answer': 'Paris',
      Level: 1,
    },
    {
      task_id: 'g2',
      question: 'Count items (use number)',
      final_answer: 1234,
      level: 2,
      file_name: 'table.csv',
    },
    {
      task_id: 'g3',
      Question: 'List the two names',
      'Final answer': 'Alpha, Beta',
    },
  ];

  it('经 manifest 加载：提示含级别/附件/问题，答案断言按归一化判分', async () => {
    const manifestPath = writeManifestFixture({
      benchmark: 'gaia',
      adapter: 'gaia',
      scoringStandard: 'gaia-normalized-exact-match',
      records: [
        ...records,
        {
          task_id: 'g4',
          Question: '列出两个名字',
          'Final answer': 'Alpha, Beta',
        },
      ],
    });
    const loaded = await loadBenchmarkTasks({
      manifestPath,
      adapter: gaiaAdapter,
    });
    expect(loaded.tasks).toHaveLength(4);
    const [g1, g2, g3] = loaded.tasks;
    expect(g1.prompt('/w')).toContain('Which is the capital of France?');
    expect(g2.prompt('/w')).toContain('table.csv');
    expect(g2.prompt('/w')).toContain('Level 2');

    expect((await g1.assert(ctx('The Paris.'))).pass).toBe(true);
    expect((await g1.assert(ctx('Lyon'))).pass).toBe(false);
    expect((await g2.assert(ctx('1,234'))).pass).toBe(true);
    expect((await g2.assert(ctx('1235'))).pass).toBe(false);
    expect((await g3.assert(ctx('beta, alpha'))).pass).toBe(true);
    expect(g3.source).toMatchObject({
      benchmark: 'gaia',
      instanceId: 'g3',
      scoringStandard: 'gaia-normalized-exact-match',
    });
  });

  it('scoreGaiaAnswer：大小写/冠词/标点/布尔/数值容差/列表', () => {
    expect(scoreGaiaAnswer('eiffel tower', 'The Eiffel Tower.').pass).toBe(
      true
    );
    expect(scoreGaiaAnswer('Yes', 'true').pass).toBe(true);
    expect(scoreGaiaAnswer('no', 'False').pass).toBe(true);
    expect(scoreGaiaAnswer('3.1416', '3.14159').pass).toBe(true);
    expect(scoreGaiaAnswer('  ', 'Paris').pass).toBe(false);
    expect(scoreGaiaAnswer('Beta; Alpha', 'alpha, beta').pass).toBe(true);
  });

  it('缺 task_id / Question / Final answer ⇒ 显式抛错', () => {
    const source: BenchmarkSourceContext = {
      benchmark: 'gaia',
      version: 'v1.0',
      split: 'test',
      license: 'TEST',
      scoringStandard: 'gaia-normalized-exact-match',
    };
    expect(() =>
      gaiaAdapter.toTasks([{ Question: 'q', 'Final answer': 'a' }], source)
    ).toThrow('task_id');
    expect(() =>
      gaiaAdapter.toTasks([{ task_id: 'x', 'Final answer': 'a' }], source)
    ).toThrow('Question');
    expect(() =>
      gaiaAdapter.toTasks([{ task_id: 'x', Question: 'q' }], source)
    ).toThrow('Final answer');
  });
});

describe('τ-bench 适配器', () => {
  const swapRecord = {
    id: '7',
    user_id: 'user_1',
    instruction: 'I want to exchange the tablet in order #W2378.',
    actions: [
      { name: 'find_user_id_by_email', arguments: { email: 'a@b.com' } },
      {
        name: 'exchange_delivered_order_items',
        arguments: { order_id: '#W2378', item_ids: ['1', '2'] },
      },
    ],
    communicate_info: ['exchange confirmed'],
    nl_assertions: ['agent confirms the exchange'],
  };

  it('经 manifest 加载：提示含用户请求，判分按写操作多重集（顺序无关）', async () => {
    const manifestPath = writeManifestFixture({
      benchmark: 'tau-bench-retail',
      adapter: 'tau-bench',
      scoringStandard: 'tau-bench-action-plan-match',
      records: [swapRecord],
    });
    const loaded = await loadBenchmarkTasks({
      manifestPath,
      adapter: tauBenchAdapter,
    });
    expect(loaded.tasks).toHaveLength(1);
    const task = loaded.tasks[0];
    expect(task.source).toMatchObject({
      benchmark: 'tau-bench-retail',
      instanceId: '7',
      scoringStandard: 'tau-bench-action-plan-match',
    });
    expect(task.prompt('/w')).toContain('order #W2378');

    // 顺序与记录相反，仍应通过（官方以 DB 终态验收）
    const plan = [
      {
        name: 'exchange_delivered_order_items',
        arguments: { order_id: '#W2378', item_ids: ['1', '2'] },
      },
      { name: 'find_user_id_by_email', arguments: { email: 'a@b.com' } },
    ];
    expect((await task.assert(ctx(JSON.stringify(plan)))).pass).toBe(true);
  });

  it('工厂可注入领域政策与写操作定义', () => {
    const source: BenchmarkSourceContext = {
      benchmark: 'tau-bench-retail',
      version: 'v1.0',
      split: 'test',
      license: 'TEST',
      scoringStandard: 'tau-bench-action-plan-match',
    };
    const adapter = createTauBenchAdapter({
      domain: 'retail',
      policy: 'Exchange is allowed within 30 days of delivery.',
      tools: [
        {
          name: 'exchange_delivered_order_items',
          description: 'Exchange items in a delivered order',
          parameters: { type: 'object', properties: {} },
        },
      ],
    });
    const [task] = adapter.toTasks([swapRecord], source);
    const promptText = task.prompt('/w');
    expect(promptText).toContain('领域：retail');
    expect(promptText).toContain('within 30 days');
    expect(promptText).toContain('exchange_delivered_order_items');
  });

  it('checkTauBenchActions：数量不符 / 参数不符 / 非 JSON 均失败', () => {
    expect(
      checkTauBenchActions(
        '```json\n[{"name":"exchange_delivered_order_items","arguments":{"order_id":"#W2378","item_ids":["1","2"]}},{"name":"find_user_id_by_email","arguments":{"email":"a@b.com"}}]\n```',
        swapRecord
      ).pass
    ).toBe(true);

    const tooFew = checkTauBenchActions(
      '[{"name":"exchange_delivered_order_items","arguments":{"order_id":"#W2378","item_ids":["1","2"]}}]',
      swapRecord
    );
    expect(tooFew.pass).toBe(false);
    expect(tooFew.reason).toContain('写操作数量不符');

    const wrongArgs = checkTauBenchActions(
      '[{"name":"exchange_delivered_order_items","arguments":{"order_id":"#W2378","item_ids":["1"]}},{"name":"find_user_id_by_email","arguments":{"email":"a@b.com"}}]',
      swapRecord
    );
    expect(wrongArgs.pass).toBe(false);

    const noJson = checkTauBenchActions('I will exchange it', swapRecord);
    expect(noJson.pass).toBe(false);
    expect(noJson.reason).toContain('JSON');
  });

  it('缺 id / instruction / actions 或 actions 为空 ⇒ 显式抛错（不静默跳过）', () => {
    const source: BenchmarkSourceContext = {
      benchmark: 'tau-bench-retail',
      version: 'v1.0',
      split: 'test',
      license: 'TEST',
      scoringStandard: 'tau-bench-action-plan-match',
    };
    expect(() =>
      tauBenchAdapter.toTasks([{ instruction: 'hi', actions: [] }], source)
    ).toThrow('缺少 id');
    expect(() =>
      tauBenchAdapter.toTasks([{ id: '1', actions: [] }], source)
    ).toThrow('缺少 instruction');
    expect(() =>
      tauBenchAdapter.toTasks([{ id: '1', instruction: 'hi' }], source)
    ).toThrow('缺少 actions');
    expect(() =>
      tauBenchAdapter.toTasks(
        [{ id: '1', instruction: 'hi', actions: [] }],
        source
      )
    ).toThrow('actions 为空');
  });
});
