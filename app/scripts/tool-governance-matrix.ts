/**
 * #1899：生成逐工具规范性矩阵基线（只读派生，不手抄第二份清单）。
 * 用法：bun app/scripts/tool-governance-matrix.ts [output.md]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.NODE_ENV ??= 'test';

const { resolveToolVisibilityReport } = await import(
  '../src/tools/toolVisibilityReport'
);

const rows = resolveToolVisibilityReport({ surface: 'full' });
const counts = { registered: 0, conditional: 0 };
for (const row of rows) counts[row.registration] += 1;

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const output = resolve(
  process.argv[2] ??
    resolve(
      repoRoot,
      'dev_docs/20261230/工具逐项规范性矩阵-20261230.md',
    ),
);
mkdirSync(dirname(output), { recursive: true });
const lines = [
  '# 工具逐项规范性矩阵（2026-12-30 基线）',
  '',
  '> 由 `resolveToolVisibilityReport({ surface: \'full\' })` 派生，覆盖内置常量表 ∪ 运行期登记工具（含插件/模块动态工具），口径与 `filterToolsByTask` 同源。',
  '',
  `- 总工具数：${rows.length}`,
  `- registered：${counts.registered}；conditional：${counts.conditional}`,
  '- 维度：name / category / registration / effective / visibleByDefault / risk / reasons / conditionalReason / disposition',
  '',
  '| 工具 | category | registration | effective | defaultVisible | risk | reasons | 条件原因/处置 |',
  '|---|---|---|---|---|---|---|---|',
];
for (const row of rows) {
  const extra = [row.conditionalReason, row.disposition]
    .filter(Boolean)
    .join('/');
  lines.push(
    `| ${[
      row.name,
      row.category,
      row.registration,
      row.effective,
      String(row.visibleByDefault),
      row.risk,
      row.reasons.join(',') || '-',
      extra || '-',
    ]
      .map((v) => String(v).replace(/\|/g, '\\|'))
      .join(' | ')} |`,
  );
}
writeFileSync(output, lines.join('\n') + '\n');
const baselinePath = resolve(
  repoRoot,
  '.trae/architecture/tool-governance-matrix-baseline.json',
);
mkdirSync(dirname(baselinePath), { recursive: true });
writeFileSync(
  baselinePath,
  JSON.stringify(
    {
      generatedAt: '2026-12-30',
      source: 'resolveToolVisibilityReport({ surface: "full" })',
      total: rows.length,
      counts,
      tools: rows,
    },
    null,
    2,
  ) + '\n',
);
console.log(`wrote ${rows.length} tools to ${output} and ${baselinePath}`);
