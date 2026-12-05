// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * shell 工具描述与安全门口径一致性（2026-12-05）。
 *
 * 背景：`bash` 描述曾推荐「复杂脚本可前缀 powershell -Command」，而安全门会拒绝
 * 复合 PowerShell 包装；`powershell` 描述也未说明不支持控制流 —— 近 7 天真实会话
 * 因此产生 125 次安全门拦截（控制流 54 / 重定向 32）。
 *
 * 本用例锁定**模型实际看到的 zh-CN 资源**（不是源码 getter），防止描述回退。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const zh = JSON.parse(
  readFileSync(
    join(import.meta.dir, '../../prompts/zh-CN/tool-descriptions.json'),
    'utf8'
  )
) as { descriptions: Record<string, string> };

describe('shell 工具描述与安全门口径一致', () => {
  it('bash：不再推荐 powershell 包装，并列出被拒形态与替代工具', () => {
    const d = zh.descriptions['bash'] ?? '';
    expect(d).not.toContain('powershell -Command');
    expect(d).toContain('if/for/foreach');
    expect(d).toContain('重定向');
    expect(d).toContain('$()/反引号');
    expect(d).toContain('powershell 工具');
    expect(d).toContain('file_read/glob/grep');
  });

  it('powershell：声明仅单条命令/管道，并给出控制流替代写法', () => {
    const d = zh.descriptions['powershell'] ?? '';
    expect(d).toContain('单条命令');
    expect(d).toContain('控制流');
    expect(d).toContain('重定向');
    expect(d).toContain('Where-Object/Select-Object');
  });
});
