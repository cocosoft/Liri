// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * Task 4：notesContext 提示词段落 —— 按当前用户查询检索笔记并注入摘要（带预算截断）。
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  resolveDataSubDir,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { notebookManager } from '@openliri/tool-code';
import { setCurrentKnowledgeQuery } from '@openliri/service/services/prompt/KnowledgePromptProvider';
import { isSectionVisibleIn } from '@openliri/service/services/prompt/promptSectionLayers';
import { BUILTIN_SECTIONS } from '../../src/context/promptSections/builtinSections';

let root = '';
const section = BUILTIN_SECTIONS.notesContext;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-context-'));
  setUserDataDirOverride(root);
  const notesDir = join(root, 'data', 'notebooks');
  mkdirSync(notesDir, { recursive: true });
  notebookManager.setNotebookDir(notesDir);
  writeFileSync(
    join(notesDir, 'plant-note.md'),
    '# 光合作用\nneedle 是植物把光能转为化学能的过程。',
    'utf8'
  );
  setCurrentKnowledgeQuery('needle');
});

afterEach(() => {
  setCurrentKnowledgeQuery('');
  setUserDataDirOverride(null);
  notebookManager.setNotebookDir(resolveDataSubDir('notebooks'));
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('notesContext 段落（Task 4）', () => {
  test('按当前查询命中笔记并注入标题/路径/片段', async () => {
    const rendered = await section.compute();
    expect(rendered).toBeTruthy();
    expect(rendered).toContain('## 相关笔记');
    expect(rendered).toContain('plant-note');
    expect(rendered).toContain('needle');
    expect(rendered).toContain('[user/manual]');
    expect(rendered).toContain('notebook 工具');
  });

  test('无命中 / 空查询 ⇒ 返回 null（不产生空段落）', async () => {
    setCurrentKnowledgeQuery('zzz-no-such-keyword');
    expect(await section.compute()).toBeNull();
    setCurrentKnowledgeQuery('');
    expect(await section.compute()).toBeNull();
  });

  test('输出受字符预算限制', async () => {
    const notesDir = join(root, 'data', 'notebooks');
    for (let i = 0; i < 6; i++) {
      writeFileSync(
        join(notesDir, `long-${i}.md`),
        `# long-${i}\n${'needle '.repeat(200)}`,
        'utf8'
      );
    }
    const rendered = await section.compute();
    expect(rendered).toBeTruthy();
    expect(rendered!.length).toBeLessThanOrEqual(1300);
  });

  test('会话模式（conversation/local）可见', () => {
    expect(isSectionVisibleIn('notesContext', 'full')).toBe(true);
    expect(isSectionVisibleIn('notesContext', 'conversation')).toBe(true);
    expect(isSectionVisibleIn('notesContext', 'local')).toBe(true);
    expect(isSectionVisibleIn('notesContext', 'minimal')).toBe(false);
  });
});
