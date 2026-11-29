/**
 * 双轨启动对照脚本的纯函数（S5，2026-11-29）
 *
 * 只测**解析与判据**，不 spawn 真实进程（真机对照按方案 §4.5 手动/发版前执行）。
 */
import { describe, expect, it } from 'bun:test';

import {
  collectFailures,
  compareTracks,
  extractToolCount,
  parseInlinePhases,
  parseInlineTotalMs,
  parsePipelinePhases,
  type TrackRun,
} from '../../scripts/compare-boot-paths.js';

const pipelineLog = [
  '{"message":"[Boot] 阶段 2/8: 配置加载 — 1 ok, 0 fail (50ms)"}',
  '{"message":"[Boot] 阶段 5/8: 领域模块初始化 — 3 ok, 1 fail (420ms)"}',
].join('\n');

const inlineLog = [
  '{"level":"info","message":"启动完成 (1250ms)"}',
  '{"level":"info","message":"  T1_module_init: 320.5ms (25.6%)"}',
  '{"level":"info","message":"  T2_dispatch: 40.0ms (3.2%)"}',
  '{"level":"warning","message":"SmartRouter 初始化失败（非致命，使用静态路由）"}',
  '{"level":"error","module":"config:ConfigManager","message":"[fileNotExist] ENOENT"}',
  '{"level":"error","module":"config:ConfigManager","message":"[fileNotExist] ENOENT"}',
].join('\n');

function mkRun(over: Partial<TrackRun> = {}): TrackRun {
  return {
    track: 'inline',
    ready: true,
    readyMs: 1000,
    exitCode: null,
    toolTotal: 63,
    channelsStatus: 200,
    failures: [],
    phases: [],
    selfReportedTotalMs: null,
    lastProbe: 'HTTP 200',
    logPath: '/tmp/x.log',
    ...over,
  };
}

describe('阶段日志解析', () => {
  it('管道轨：解析 [Boot] 阶段行', () => {
    expect(parsePipelinePhases(pipelineLog)).toEqual([
      { label: '配置加载', ms: 50 },
      { label: '领域模块初始化', ms: 420 },
    ]);
  });

  it('内联轨：解析阶段行与自报总耗时', () => {
    expect(parseInlinePhases(inlineLog)).toEqual([
      { label: 'T1_module_init', ms: 320.5 },
      { label: 'T2_dispatch', ms: 40 },
    ]);
    expect(parseInlineTotalMs(inlineLog)).toBe(1250);
  });
});

describe('失败集合归一', () => {
  it('步骤失败按名归一 + error 级按模块去重', () => {
    expect(collectFailures(inlineLog)).toEqual([
      'error:config:ConfigManager',
      'step:SmartRouter',
    ]);
  });
});

describe('extractToolCount', () => {
  it('裸数组（当前真实形态）与 {tools:[…]} 都接受', () => {
    expect(extractToolCount([{ name: 'a' }, { name: 'b' }])).toBe(2);
    expect(extractToolCount({ tools: [{ name: 'a' }] })).toBe(1);
  });

  it('解析不出工具列表 ⇒ null（不冒充 0 个）', () => {
    expect(extractToolCount({ error: 'starting' })).toBeNull();
    expect(extractToolCount(null)).toBeNull();
    expect(extractToolCount('oops')).toBeNull();
  });
});

describe('compareTracks 判据', () => {
  it('指标一致 ⇒ 硬判据全过', () => {
    const checks = compareTracks(mkRun(), mkRun({ track: 'pipeline' }));
    expect(checks.filter((c) => c.hard).every((c) => c.pass)).toBe(true);
  });

  it('工具数不同 ⇒ 该硬判据失败', () => {
    const checks = compareTracks(
      mkRun(),
      mkRun({ track: 'pipeline', toolTotal: 60 })
    );
    const check = checks.find((c) => c.name === '工具数一致');
    expect(check?.pass).toBe(false);
    expect(check?.hard).toBe(true);
  });

  it('两轨都 0 个工具 ⇒ 不算一致（说明都没到业务面就绪）', () => {
    const checks = compareTracks(
      mkRun({ toolTotal: 0 }),
      mkRun({ track: 'pipeline', toolTotal: 0 })
    );
    expect(checks.find((c) => c.name === '工具数一致')?.pass).toBe(false);
  });

  it('失败集不同 ⇒ 该硬判据失败', () => {
    const checks = compareTracks(
      mkRun(),
      mkRun({ track: 'pipeline', failures: ['step:OTel'] })
    );
    expect(checks.find((c) => c.name === '失败集相等')?.pass).toBe(false);
  });

  it('耗时判据：单轮仅告警，多轮中位数为硬判据', () => {
    const slow = mkRun({ track: 'pipeline', readyMs: 1500 });
    const soft = compareTracks(mkRun(), slow).find(
      (c) => c.name === '就绪耗时不劣化 >20%'
    );
    expect(soft?.pass).toBe(false);
    expect(soft?.hard).toBe(false);

    const hard = compareTracks(mkRun(), slow, {
      medianOfRuns: true,
    }).find((c) => c.name === '就绪耗时不劣化 >20%');
    expect(hard?.hard).toBe(true);
  });
});
