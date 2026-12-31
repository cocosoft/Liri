import { describe, expect, test } from 'bun:test';
import {
  getShellSystemGuide,
  getShellToolDescription,
  getShellToolSearchHint,
  SHELL_TOOL_DESCRIPTIONS,
  SHELL_TOOL_SEARCH_HINTS,
} from '../shellGuide';

describe('single-source shell descriptions and guide (Task 6)', () => {
  test('bash description: Windows is cmd.exe, no PowerShell cmdlets inside bash', () => {
    const d = getShellToolDescription('bash', 'zh-CN');
    expect(d).toContain('cmd.exe');
    expect(d).toContain('不要把 PowerShell cmdlet 写进 bash');
    expect(d).toContain('powershell 工具');
    expect(d).toContain('重定向');
    expect(d).toContain('file_write');
    expect(d).toContain('输出自动截断');
    expect(d).not.toContain('powershell -Command');
  });

  test('powershell description: readonly foreach + redirect/file_write + truncation', () => {
    const d = getShellToolDescription('powershell', 'zh-CN');
    expect(d).toContain('单条命令');
    expect(d).toContain('只读 foreach');
    expect(d).toContain('Where-Object/Select-Object');
    expect(d).toContain('file_write');
    expect(d).toContain('输出自动截断');
  });

  test('en-US descriptions share the same single source and tokens', () => {
    expect(getShellToolDescription('bash', 'en-US')).toContain('cmd.exe');
    expect(getShellToolDescription('bash', 'en-US')).toContain('powershell');
    expect(getShellToolDescription('powershell', 'en-US')).toContain(
      'readonly foreach'
    );
    expect(SHELL_TOOL_DESCRIPTIONS['zh-CN'].bash).toBe(
      getShellToolDescription('bash', 'zh-CN')
    );
  });

  test('search hints share single source and expose platform semantics', () => {
    expect(getShellToolSearchHint('bash')).toBe(SHELL_TOOL_SEARCH_HINTS.bash);
    expect(getShellToolSearchHint('bash')).toContain('cmd.exe');
    expect(getShellToolSearchHint('powershell')).toBe(
      SHELL_TOOL_SEARCH_HINTS.powershell
    );
    expect(getShellToolSearchHint('powershell')).toContain('PowerShell');
  });

  test('system guide covers wrong shell, redirect/substitution, truncation, file tools', () => {
    const guide = getShellSystemGuide('zh-CN');
    expect(guide).toContain('cmd.exe');
    expect(guide).toContain('powershell 工具');
    expect(guide).toContain('file_write');
    expect(guide).toContain('head/tail');
    expect(guide).toContain('$()');
  });
});
