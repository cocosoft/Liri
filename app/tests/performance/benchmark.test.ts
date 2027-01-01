/**
 * 性能基准测试套件
 * 使用 bun:test + perf_hooks（零外部依赖）
 * 覆盖 2 个子系统: Gateway 协议 · Notebook 操作
 *
 * 运行: bun test tests/performance/benchmark.test.ts
 */

import { describe, it, expect, beforeAll } from 'bun:test';
import { performance } from 'perf_hooks';

import { NotebookToolImpl } from '@openliri/tool-code/notebook/NotebookToolImpl';

// OAuthAuth benchmark 已删除：OAuthAuth（2026-08 重构迁移）已不存在，旧基准/类型桩不再保留（#2962）。

/**
 * 基准测试结果接口
 */
interface BenchmarkResult {
  avg: number;
  min: number;
  max: number;
  ops: number;
  samples: number;
}

/**
 * 执行同步基准测试
 * @param fn 被测同步函数
 * @param iterations 迭代次数
 * @param warmup 预热次数
 */
function runBenchmark(
  fn: () => void,
  iterations: number,
  warmup: number = Math.min(100, iterations)
): BenchmarkResult {
  for (let i = 0; i < warmup; i++) {
    fn();
  }

  const times: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    fn();
    const end = performance.now();
    times.push(end - start);
  }

  const total = times.reduce((a, b) => a + b, 0);
  const avgMs = total / iterations;

  return {
    avg: Math.round(avgMs * 1000) / 1000,
    min: Math.round(Math.min(...times) * 1000) / 1000,
    max: Math.round(Math.max(...times) * 1000) / 1000,
    ops: avgMs > 0 ? Math.round(1000 / avgMs) : 0,
    samples: iterations,
  };
}

/**
 * 执行异步基准测试
 * @param fn 被测异步函数
 * @param iterations 迭代次数
 * @param warmup 预热次数
 */
async function runBenchmarkAsync(
  fn: () => Promise<void>,
  iterations: number,
  warmup: number = Math.min(50, iterations)
): Promise<BenchmarkResult> {
  for (let i = 0; i < warmup; i++) {
    await fn();
  }

  const times: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    await fn();
    const end = performance.now();
    times.push(end - start);
  }

  const total = times.reduce((a, b) => a + b, 0);
  const avgMs = total / iterations;

  return {
    avg: Math.round(avgMs * 1000) / 1000,
    min: Math.round(Math.min(...times) * 1000) / 1000,
    max: Math.round(Math.max(...times) * 1000) / 1000,
    ops: avgMs > 0 ? Math.round(1000 / avgMs) : 0,
    samples: iterations,
  };
}

/**
 * 格式化输出基准测试结果
 */
function logBenchmark(suite: string, label: string, r: BenchmarkResult): void {
  console.log(
    `  [${suite}] ${label.padEnd(44)} ` +
      `avg=${String(r.avg).padStart(8)}ms  ` +
      `min=${String(r.min).padStart(8)}ms  ` +
      `max=${String(r.max).padStart(8)}ms  ` +
      `ops=${String(r.ops).padStart(6)}/s  ` +
      `(n=${r.samples})`
  );
}

/**
 * 断言基准测试结果在合理范围内
 */
function assertBenchmark(r: BenchmarkResult, maxAvgMs: number): void {
  expect(r.avg).toBeLessThan(maxAvgMs);
  expect(r.ops).toBeGreaterThan(0);
}

// ============================================================
// 1. Gateway 协议帧创建性能
// ============================================================
describe('Gateway 协议帧创建', () => {
  it('RequestFrame 创建吞吐量', () => {
    const r = runBenchmark(() => {
      JSON.parse(
        JSON.stringify({
          type: 'request',
          id: 'req-001',
          method: 'chat.completions',
          params: {
            model: 'gpt-4',
            messages: [{ role: 'user', content: 'hello' }],
          },
        })
      );
    }, 5000);
    logBenchmark('Gateway', 'RequestFrame 序列化+反序列化', r);
    assertBenchmark(r, 0.05);
  });

  it('ResponseFrame 创建吞吐量', () => {
    const r = runBenchmark(() => {
      JSON.parse(
        JSON.stringify({
          type: 'response',
          id: 'resp-001',
          result: { choices: [{ text: 'Hello!' }] },
        })
      );
    }, 5000);
    logBenchmark('Gateway', 'ResponseFrame 序列化+反序列化', r);
    assertBenchmark(r, 0.05);
  });

  it('EventFrame 创建吞吐量', () => {
    const r = runBenchmark(() => {
      JSON.parse(
        JSON.stringify({
          type: 'event',
          event: 'progress',
          data: { percent: 50, stage: 'processing' },
        })
      );
    }, 5000);
    logBenchmark('Gateway', 'EventFrame 序列化+反序列化', r);
    assertBenchmark(r, 0.05);
  });

  it('ErrorFrame 创建吞吐量', () => {
    const r = runBenchmark(() => {
      JSON.parse(
        JSON.stringify({
          type: 'error',
          error: { code: 'INTERNAL_ERROR', message: 'Something went wrong' },
        })
      );
    }, 5000);
    logBenchmark('Gateway', 'ErrorFrame 序列化+反序列化', r);
    assertBenchmark(r, 0.05);
  });

  it('混合帧批量创建吞吐量', () => {
    const frames = [
      { type: 'request', id: 'req-001', method: 'test', params: { x: 1 } },
      { type: 'response', id: 'resp-001', result: { ok: true } },
      { type: 'event', event: 'update', data: { status: 'done' } },
      { type: 'error', error: { code: 'ERR', message: 'fail' } },
    ];

    const r = runBenchmark(() => {
      for (const f of frames) {
        JSON.parse(JSON.stringify(f));
      }
    }, 2000);
    logBenchmark('Gateway', '4种混合帧 批量序列化+反序列化', r);
    assertBenchmark(r, 0.1);
  });
});

// OAuth 认证性能基准已删除：OAuthAuth（2026-08 重构迁移）不再存在，
// 旧基准/类型桩已移除（#2962）；当前认证实现另见 auth/OAuth 模块基准（如需另立）。

// ============================================================
// 3. Notebook 操作性能
// ============================================================
describe('Notebook 操作', () => {
  let notebookTool: NotebookToolImpl;

  // 用例间共享的实例必须在本组**所有** it 之前就绪：randomize 下"实例创建"不保证先跑
  beforeAll(() => {
    notebookTool = new NotebookToolImpl();
  });

  it('NotebookToolImpl 实例创建', () => {
    expect(notebookTool).toBeDefined();
  });

  it('创建 Notebook 吞吐量', async () => {
    const r = await runBenchmarkAsync(async () => {
      await notebookTool.createNotebook(`bench-${Date.now()}`);
    }, 200);
    logBenchmark('Notebook', 'createNotebook', r);
    assertBenchmark(r, 5);
  });

  it('添加代码单元格吞吐量', async () => {
    const nb = await notebookTool.createNotebook('add-cell-bench');

    const r = await runBenchmarkAsync(async () => {
      await notebookTool.addCodeCell(nb, 'console.log("hello");', 'javascript');
    }, 200);
    logBenchmark('Notebook', 'addCodeCell', r);
    assertBenchmark(r, 5);
  });

  it('添加 Markdown 单元格吞吐量', async () => {
    const nb = await notebookTool.createNotebook('add-md-bench');

    const r = await runBenchmarkAsync(async () => {
      await notebookTool.addMarkdownCell(
        nb,
        '## Section Title\n\nSome description text.'
      );
    }, 200);
    logBenchmark('Notebook', 'addMarkdownCell', r);
    assertBenchmark(r, 5);
  });

  it('导出 Markdown 吞吐量', async () => {
    const nb = await notebookTool.createNotebook('export-md-bench');
    for (let i = 0; i < 10; i++) {
      await notebookTool.addCodeCell(nb, `const x = ${i};`, 'javascript');
      await notebookTool.addMarkdownCell(nb, `Step ${i} explanation.`);
    }

    const r = await runBenchmarkAsync(
      () => notebookTool.exportNotebook(nb, 'markdown').then(() => {}),
      200
    );
    logBenchmark('Notebook', 'exportToMarkdown (10 cells)', r);
    assertBenchmark(r, 5);
  });

  it('导出 HTML 吞吐量', async () => {
    const nb = await notebookTool.createNotebook('export-html-bench');
    for (let i = 0; i < 10; i++) {
      await notebookTool.addCodeCell(nb, `const y = ${i};`, 'javascript');
      await notebookTool.addMarkdownCell(nb, `Info ${i}.`);
    }

    const r = await runBenchmarkAsync(
      () => notebookTool.exportNotebook(nb, 'html').then(() => {}),
      200
    );
    logBenchmark('Notebook', 'exportToHTML (10 cells)', r);
    assertBenchmark(r, 5);
  });

  it('导出 PDF（打印就绪 HTML）吞吐量', async () => {
    const nb = await notebookTool.createNotebook('export-pdf-bench');
    for (let i = 0; i < 10; i++) {
      await notebookTool.addCodeCell(nb, `const z = ${i};`, 'javascript');
      await notebookTool.addMarkdownCell(nb, `Note ${i}.`);
    }

    const r = await runBenchmarkAsync(
      () => notebookTool.exportNotebook(nb, 'pdf').then(() => {}),
      200
    );
    logBenchmark('Notebook', 'exportToPDF (10 cells)', r);
    // 导出已改为真实 PDF 构造（复用 PDFTool 字体解析/嵌入）；旧 5ms 阈值对应
    // 旧版打印就绪 HTML 路径。当前本机 200 次平均约 12ms，阈值按证据调整为 25ms。
    assertBenchmark(r, 25);
  });
});

// ============================================================
// 4. 总览报告
// ============================================================
describe('性能基准总览', () => {
  it('打印基准测试概要', () => {
    console.log('\n');
    console.log('='.repeat(100));
    console.log('  Liri 性能基准测试报告');
    console.log('  ' + new Date().toISOString());
    console.log('='.repeat(100));
    console.log('  测试环境:');
    console.log(`  Node.js: ${process.version}`);
    console.log(`  Platform: ${process.platform} ${process.arch}`);
    console.log(
      `  Memory: ${Math.round(process.memoryUsage().heapTotal / 1024 / 1024)}MB heap`
    );
    console.log('='.repeat(100));
    console.log('\n');
  });
});
