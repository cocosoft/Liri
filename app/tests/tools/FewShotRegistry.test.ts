// MIT License
// Copyright (c) 2026 190615273@qq.com

// P1-11: Few-shot 示例管理系统测试
import { describe, it, expect } from 'bun:test';
import {
  BUILTIN_EXAMPLES,
  renderFewShotPrompt,
  findFewShotEntry,
  getFewShotToolNames,
  type FewShotEntry,
} from '../../src/tools/FewShotRegistry';
import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants/toolNameConstants';

describe('FewShotRegistry — 示例管理系统', () => {
  describe('BUILTIN_EXAMPLES', () => {
    it('covers 10 core tools', () => {
      expect(BUILTIN_EXAMPLES.length).toBeGreaterThanOrEqual(10);
    });

    it('each tool has >= 3 examples', () => {
      for (const entry of BUILTIN_EXAMPLES) {
        expect(entry.examples.length).toBeGreaterThanOrEqual(3);
      }
    });

    it('each example has required fields', () => {
      for (const entry of BUILTIN_EXAMPLES) {
        for (const ex of entry.examples) {
          expect(ex.scenario).toBeTruthy();
          expect(ex.expectedBehavior).toBeTruthy();
          expect(Array.isArray(ex.commonMistakes)).toBe(true);
        }
      }
    });

    it('each entry has usage guide', () => {
      for (const entry of BUILTIN_EXAMPLES) {
        expect(entry.usageGuide.length).toBeGreaterThan(0);
      }
    });

    it('all tool names are unique', () => {
      const names = BUILTIN_EXAMPLES.map((e) => e.toolName);
      const uniqueNames = new Set(names);
      expect(uniqueNames.size).toBe(names.length);
    });

    /**
     * 2026-12-06 真机 `session_mwpj4amge75a67ec4f`：系统提示词注入的示例使用
     * Claude Code 名称 `read_file`/`write_file`/`edit_file`，模型照抄后得到
     * `Tool read_file not found`。示例里的工具名必须是本仓真实注册名。
     */
    it('所有示例工具名均为真实注册名（禁止 CC 别名）', () => {
      const valid = new Set<string>(Object.values(TOOL_NAME_CONSTANTS));
      for (const entry of BUILTIN_EXAMPLES) {
        expect(valid.has(entry.toolName)).toBe(true);
      }
    });

    it('注入文本不再出现 read_file / write_file / edit_file 或 CC 风格参数', () => {
      const prompt = BUILTIN_EXAMPLES.map(renderFewShotPrompt).join('\n');
      expect(prompt).not.toMatch(/\b(read_file|write_file|edit_file)\b/);
      expect(prompt).not.toContain('output_mode');
      expect(prompt).not.toContain('-C 参数');
      expect(prompt).not.toContain('-i 标志');
      // todo_write / web_search 的真实参数契约（2026-12-06）
      expect(prompt).not.toContain('merge');
      expect(prompt).not.toContain('summary');
      expect(prompt).not.toContain('priority');
      expect(prompt).not.toContain('lr 参数');
    });
  });

  describe('renderFewShotPrompt', () => {
    it('renders prompt with tool name and usage guide', () => {
      const result = renderFewShotPrompt(BUILTIN_EXAMPLES[0]);
      expect(result).toContain('## file_read');
      expect(result).toContain('Usage:');
      expect(result).toContain('### Examples');
    });

    it('renders examples with common mistakes', () => {
      const result = renderFewShotPrompt(BUILTIN_EXAMPLES[0]);
      expect(result).toContain('Avoid:');
    });

    it('renders without examples section when empty', () => {
      const emptyEntry: FewShotEntry = {
        toolName: 'empty',
        usageGuide: 'No examples',
        examples: [],
      };
      const result = renderFewShotPrompt(emptyEntry);
      expect(result).not.toContain('### Examples');
    });
  });

  describe('findFewShotEntry', () => {
    it('finds entry by tool name', () => {
      const entry = findFewShotEntry('file_read');
      expect(entry).toBeDefined();
      expect(entry!.toolName).toBe('file_read');
    });

    it('returns undefined for unknown tool', () => {
      const entry = findFewShotEntry('nonexistent_tool');
      expect(entry).toBeUndefined();
    });

    it('finds all registered tools', () => {
      const names = [
        'file_read',
        'file_write',
        'grep',
        'bash',
        'file_edit',
        'glob',
        'web_search',
        'web_fetch',
        'todo_write',
        'ask_user_question',
      ];
      for (const name of names) {
        expect(findFewShotEntry(name)).toBeDefined();
      }
    });
  });

  describe('getFewShotToolNames', () => {
    it('returns all registered tool names', () => {
      const names = getFewShotToolNames();
      expect(names).toContain('file_read');
      expect(names).toContain('glob');
      expect(names).toContain('todo_write');
    });

    it('count matches BUILTIN_EXAMPLES', () => {
      expect(getFewShotToolNames().length).toBe(BUILTIN_EXAMPLES.length);
    });
  });
});
