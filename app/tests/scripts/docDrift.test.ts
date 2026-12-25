/**
 * 文档漂移门禁自证（Phase 0-2）：
 * 每个检查器都必须能被“合成违规样例”判红，防止扫描路径写错后静默 0 站点假绿。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  collectBrokenLinks,
  collectInvalidCommands,
  diffBaseline,
} from '../../../scripts/doc-drift/core';
import {
  parseTauriCommands,
  renderTauriCommands,
} from '../../../scripts/doc-drift/generate';
import {
  runConfig,
  runReadmeTree,
  runTools,
} from '../../../scripts/doc-drift/check';

let root = '';
let origError: typeof console.error;

function write(rel: string, content: string): void {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'doc-drift-'));
  origError = console.error;
  console.error = () => {};
});

afterEach(() => {
  console.error = origError;
  rmSync(root, { recursive: true, force: true });
});

describe('doc-drift：链接检查', () => {
  it('缺失相对链接被捕获；有效链接/代码围栏/外链/锚点被忽略', () => {
    write('target.md', '# ok');
    write(
      'README.md',
      [
        '[ok](./target.md)',
        '[bad](./missing.md)',
        '`[code](./code-missing.md)`',
        '```md',
        '[fenced](./fenced-missing.md)',
        '```',
        '[ext](https://example.com)',
        '[anchor](#section)',
      ].join('\n')
    );
    const broken = collectBrokenLinks(root);
    expect(broken).toEqual([{ file: 'README.md', target: './missing.md' }]);
  });
});

describe('doc-drift：命令引用检查', () => {
  it('缺失脚本/脚本路径被捕获；有效脚本、路径与 json 示例被忽略', () => {
    write('package.json', JSON.stringify({ scripts: { ok: 'echo ok' } }));
    write(
      'app/package.json',
      JSON.stringify({ scripts: { typecheck: 'tsc --noEmit' } })
    );
    write('app/scripts/present.ts', 'export {};');
    write(
      'README.md',
      [
        '`bun run ok`',
        '`bun run typecheck`',
        '`bun run scripts/present.ts`',
        '`bun run missing-script`',
        '`bun run scripts/missing.ts`',
        '```json',
        '{"cmd":"bun run fake-script"}',
        '```',
      ].join('\n')
    );
    const invalid = collectInvalidCommands(root);
    expect(invalid.map((v) => v.command)).toEqual([
      'bun run missing-script',
      'bun run scripts/missing.ts',
    ]);
  });
});

describe('doc-drift：基线只拦新增', () => {
  it('diffBaseline 区分新增与已修复项', () => {
    const baseline = [
      { file: 'a.md', target: 'old.md' },
      { file: 'b.md', target: 'keep.md' },
    ];
    const current = [{ file: 'b.md', target: 'keep.md' }];
    const { fresh, resolved } = diffBaseline(
      current,
      baseline,
      (v) => `${v.file}\u0000${v.target}`
    );
    expect(fresh).toEqual([]);
    expect(resolved).toEqual([{ file: 'a.md', target: 'old.md' }]);
  });
});

describe('doc-drift：Tauri 命令解析', () => {
  it('只提取 generate_handler! 内 commands::* 并去掉注释/前缀', () => {
    const commands = parseTauriCommands(`
      .invoke_handler(tauri::generate_handler![
        commands::backend::start_backend,
        // commands::commented::ignored,
        commands::session::list_sessions,
      ])
    `);
    expect(commands).toEqual(['start_backend', 'list_sessions']);
    expect(renderTauriCommands(commands)).toContain('命令数：**2**');
  });
});

describe('doc-drift：配置文档检查', () => {
  function fixture(configDocExtra = ''): void {
    write('app/.env.example', 'LIRI_HTTP_PORT=18990\nLOG_LEVEL=info\n');
    write('app/config/governance.json', '{"enabled":false,"x":1}\n');
    write(
      'app/docs/配置与安全/configuration.md',
      [
        '| 变量 | 说明 |',
        '|---|---|',
        '| `LIRI_HTTP_PORT` | 端口 |',
        configDocExtra,
        '',
        '```json',
        '{"enabled":false,"x":1}',
        '```',
      ].join('\n')
    );
  }

  it('合法 fixture 通过；文档环境变量/治理示例漂移时失败', () => {
    fixture();
    expect(runConfig(root)).toBe(0);

    fixture('| `NOT_IN_ENV` | 漂移 |');
    expect(runConfig(root)).toBe(1);

    write('app/.env.example', 'LIRI_HTTP_PORT=18990\nLOG_LEVEL=info\n');
    write(
      'app/docs/配置与安全/configuration.md',
      [
        '| 变量 | 说明 |',
        '|---|---|',
        '| `LIRI_HTTP_PORT` | 端口 |',
        '',
        '```json',
        '{"enabled":true,"x":1}',
        '```',
      ].join('\n')
    );
    expect(runConfig(root)).toBe(1);
  });
});

describe('doc-drift：工具文档检查', () => {
  it('文档标题引用不存在的工具时失败；覆盖度棘轮只拦新增未文档化工具', () => {
    write(
      '.trae/architecture/doc-drift-baseline.json',
      JSON.stringify({
        version: 1,
        links: [],
        commands: [],
        toolsUndocumented: ['bash', 'task_list'],
      })
    );
    write(
      'packages/infra/src/constants/toolNames.generated.ts',
      "export const TOOL_NAMES = ['file_read', 'bash', 'task_list'] as const;\n"
    );
    write('app/docs/TOOLS.md', '### file_read - 读\n### FileEditTool - 编辑\n');
    write('app/docs/工具参考/index.md', '# 工具参考\n');
    // FileEditTool 不在 fixture 注册表（真实仓库映射到 file_edit）
    expect(runTools(root)).toBe(1);

    write(
      'packages/infra/src/constants/toolNames.generated.ts',
      "export const TOOL_NAMES = ['file_read', 'bash', 'task_list', 'file_edit'] as const;\n"
    );
    expect(runTools(root)).toBe(0);

    write(
      'packages/infra/src/constants/toolNames.generated.ts',
      "export const TOOL_NAMES = ['file_read', 'bash', 'task_list', 'file_edit', 'new_tool'] as const;\n"
    );
    expect(runTools(root)).toBe(1);

    write('app/docs/TOOLS.md', '### file_read - 读\n### GhostTool - 不存在\n');
    expect(runTools(root)).toBe(1);
  });
});

describe('doc-drift：README 结构树检查', () => {
  it('顶层目录不存在或 app/src 目录数不符时失败', () => {
    write('app/src/a/index.ts', '');
    write('app/src/b/index.ts', '');
    const tree = [
      '```',
      'Liri/',
      '├── app/  # App source (2 top-level directories)',
      '```',
    ].join('\n');
    write('README.md', tree);
    write(
      'README.zh-CN.md',
      tree.replace(
        'App source (2 top-level directories)',
        '应用源码（2 个顶层目录）'
      )
    );
    expect(runReadmeTree(root)).toBe(0);

    write(
      'README.md',
      tree.replace('2 top-level directories', '3 top-level directories')
    );
    write(
      'README.zh-CN.md',
      tree.replace(
        'App source (2 top-level directories)',
        '应用源码（2 个顶层目录）'
      )
    );
    expect(runReadmeTree(root)).toBe(1);
  });
});
