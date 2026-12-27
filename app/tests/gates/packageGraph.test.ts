/**
 * P0-2 (#76)：包级依赖图门禁核心判定测试。
 *
 * 背景：`check:circular` 只扫 `app/src`，看不到 `packages/*` 的包级环；且 45 个包的
 * `package.json` 与真实跨包 import 存在大量声明失真。本片测试纯函数（真实 import 提取 /
 * SCC 环判定 / 基线棘轮 / 未声明依赖增量），实仓结果由 `lint:package-graph` 输出。
 */
import { describe, expect, it } from 'bun:test';
import {
  extractPackageImports,
  findPackageCycles,
  comparePackageGraph,
  type PackageGraphBaseline,
} from '../../../scripts/lib/packageGraphCore';

const packages = new Map<string, string>([
  ['agent', '@openliri/agent'],
  ['tool-agent', '@openliri/tool-agent'],
  ['tool-task', '@openliri/tool-task'],
  ['knowledge', '@openliri/knowledge'],
  ['docs', '@openliri/docs'],
  ['infra', '@openliri/infra'],
]);

describe('extractPackageImports', () => {
  it('提取真实 import/export/动态 import/require，并区分 type-only 与运行时', () => {
    const files = [
      {
        file: 'packages/agent/src/strategy.ts',
        text: [
          "import { toWireToolName } from '@openliri/tool-agent/toolNameCodec';",
          "import type { Foo } from '@openliri/knowledge';",
          "export type { Bar } from '@openliri/docs';",
          "const x = await import('@openliri/infra/environment');",
          "const y = require('@openliri/tool-task');",
          "// import '@openliri/nonexistent' 注释里的不算",
          "/* export * from '@openliri/infra' 注释里的不算 */",
          "import { type OnlyType } from '@openliri/docs';",
        ].join('\n'),
      },
    ];
    const hits = extractPackageImports(files, packages);
    const byEdge = new Map(hits.map((h) => [`${h.from}->${h.to}`, h]));
    expect(byEdge.get('@openliri/agent->@openliri/tool-agent')?.runtime).toBe(
      1
    );
    expect(byEdge.get('@openliri/agent->@openliri/knowledge')?.typeOnly).toBe(
      1
    );
    expect(byEdge.get('@openliri/agent->@openliri/infra')?.runtime).toBe(1);
    expect(byEdge.get('@openliri/agent->@openliri/tool-task')?.runtime).toBe(1);
    // export type + 纯 type-only 具名 import 均算 type-only
    expect(byEdge.get('@openliri/agent->@openliri/docs')?.typeOnly).toBe(2);
    expect(byEdge.has('@openliri/agent->@openliri/nonexistent')).toBe(false);
  });
});

describe('findPackageCycles', () => {
  it('运行时 SCC 只含运行时边；type-inclusive SCC 额外含类型边', () => {
    const edges = [
      {
        from: '@openliri/agent',
        to: '@openliri/tool-agent',
        runtime: 1,
        typeOnly: 0,
      },
      {
        from: '@openliri/tool-agent',
        to: '@openliri/agent',
        runtime: 1,
        typeOnly: 0,
      },
      {
        from: '@openliri/tool-agent',
        to: '@openliri/knowledge',
        runtime: 1,
        typeOnly: 0,
      },
      {
        from: '@openliri/knowledge',
        to: '@openliri/docs',
        runtime: 0,
        typeOnly: 1,
      },
      {
        from: '@openliri/docs',
        to: '@openliri/tool-agent',
        runtime: 0,
        typeOnly: 1,
      },
    ];
    const runtime = findPackageCycles(edges, 'runtime');
    const combined = findPackageCycles(edges, 'type-inclusive');
    expect(runtime).toEqual([['@openliri/agent', '@openliri/tool-agent']]);
    expect(combined).toEqual([
      [
        '@openliri/agent',
        '@openliri/docs',
        '@openliri/knowledge',
        '@openliri/tool-agent',
      ],
    ]);
  });

  it('无环返回空数组', () => {
    const edges = [
      {
        from: '@openliri/agent',
        to: '@openliri/infra',
        runtime: 1,
        typeOnly: 0,
      },
      {
        from: '@openliri/tool-agent',
        to: '@openliri/agent',
        runtime: 1,
        typeOnly: 0,
      },
    ];
    expect(findPackageCycles(edges, 'runtime')).toEqual([]);
    expect(findPackageCycles(edges, 'type-inclusive')).toEqual([]);
  });
});

describe('comparePackageGraph 棘轮', () => {
  const base: PackageGraphBaseline = {
    version: 1,
    note: 'test',
    generatedAt: '2026-12-27T00:00:00.000Z',
    reason: 'seed',
    runtimeCycles: [
      {
        packages: ['@openliri/agent', '@openliri/tool-agent'],
        reason: 'existing runtime cycle',
        issue: 76,
        expiresAt: '2099-12-31',
      },
    ],
    typeInclusiveCycles: [
      {
        packages: [
          '@openliri/agent',
          '@openliri/docs',
          '@openliri/knowledge',
          '@openliri/tool-agent',
        ],
        reason: 'existing type cycle',
        issue: 76,
        expiresAt: '2099-12-31',
      },
    ],
    undeclaredDependencies: ['@openliri/agent -> @openliri/infra'],
  };
  const actual = {
    runtimeCycles: [['@openliri/agent', '@openliri/tool-agent']],
    typeInclusiveCycles: [
      [
        '@openliri/agent',
        '@openliri/docs',
        '@openliri/knowledge',
        '@openliri/tool-agent',
      ],
    ],
    edges: [
      {
        from: '@openliri/agent',
        to: '@openliri/infra',
        runtime: 1,
        typeOnly: 0,
      },
    ],
    declared: new Map<string, Set<string>>([['@openliri/agent', new Set([])]]),
  };

  it('与基线一致 ⇒ 无违规', () => {
    const report = comparePackageGraph(actual, base, '2026-12-27');
    expect(report.violations).toEqual([]);
  });

  it('新增运行时环 ⇒ 违规；基线中已消失的环 ⇒ 提示可下调', () => {
    const report = comparePackageGraph(
      {
        ...actual,
        runtimeCycles: [
          ['@openliri/agent', '@openliri/tool-agent'],
          ['@openliri/agent', '@openliri/tool-task'],
        ],
      },
      base,
      '2026-12-27'
    );
    expect(report.violations.some((v) => v.includes('新增运行时环'))).toBe(
      true
    );

    const shrunk = comparePackageGraph(
      { ...actual, runtimeCycles: [] },
      base,
      '2026-12-27'
    );
    expect(shrunk.violations).toEqual([]);
    expect(shrunk.hints.some((h) => h.includes('可下调基线'))).toBe(true);
  });

  it('过期基线 ⇒ 违规（fail-closed）', () => {
    const expired: PackageGraphBaseline = {
      ...base,
      runtimeCycles: [{ ...base.runtimeCycles[0]!, expiresAt: '2026-01-01' }],
    };
    const report = comparePackageGraph(actual, expired, '2026-12-27');
    expect(report.violations.some((v) => v.includes('已过期'))).toBe(true);
  });

  it('新增未声明跨包依赖 ⇒ 违规；已声明或基线内 ⇒ 通过', () => {
    const newUndeclared = comparePackageGraph(
      {
        ...actual,
        edges: [
          ...actual.edges,
          {
            from: '@openliri/agent',
            to: '@openliri/tool-task',
            runtime: 1,
            typeOnly: 0,
          },
        ],
      },
      base,
      '2026-12-27'
    );
    expect(
      newUndeclared.violations.some((v) =>
        v.includes('@openliri/agent -> @openliri/tool-task')
      )
    ).toBe(true);

    const declared = comparePackageGraph(
      {
        ...actual,
        edges: [
          ...actual.edges,
          {
            from: '@openliri/agent',
            to: '@openliri/tool-task',
            runtime: 1,
            typeOnly: 0,
          },
        ],
        declared: new Map([
          ['@openliri/agent', new Set(['@openliri/tool-task'])],
        ]),
      },
      base,
      '2026-12-27'
    );
    expect(declared.violations).toEqual([]);
  });

  it('缺基线 ⇒ fail-closed', () => {
    const report = comparePackageGraph(actual, null, '2026-12-27');
    expect(report.violations.some((v) => v.includes('缺少基线'))).toBe(true);
  });
});
