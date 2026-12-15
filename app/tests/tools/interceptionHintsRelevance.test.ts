// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * B20 P2（2026-12-15）：安全拦截提示相关性（P2-4）与脚本失败退出码约定（P2-5）。
 *
 * P2-4 现场：`attrib` / `del` / `icacls` 被白名单拒，回执却给 `web_fetch` / `http_probe` 示例。
 * P2-5 现场：清理脚本吞异常退出 0（stdout `FAILED: 55`）⇒ bash 工具结果仍标 `[OK]`。
 */
import { describe, expect, it } from 'bun:test';
import { buildWhitelistAlternativesHint } from '@openliri/tool-runtime/bash/bashSecurityGate';
import { previewBashApproval } from '@openliri/tool-runtime/bash/approvalPreview';
import { collectSections } from '../../scripts/lib/promptExportSources';

describe('B20 P2-4：白名单拦截替代提示按命令语义匹配', () => {
  it('attrib 查询文件属性 ⇒ 给 glob / file_read / powershell 只读查询，不给 HTTP', () => {
    const hint = buildWhitelistAlternativesHint('attrib');
    expect(hint).toContain('查询文件属性');
    expect(hint).toContain('glob');
    expect(hint).toContain('file_read');
    expect(hint).toContain('Get-ChildItem');
    expect(hint).not.toContain('web_fetch');
    expect(hint).not.toContain('http_probe');
  });

  it('del 删除 ⇒ 给 ask_user_question / file_write，不给 HTTP', () => {
    const hint = buildWhitelistAlternativesHint('del');
    expect(hint).toContain('ask_user_question');
    expect(hint).toContain('file_write');
    expect(hint).not.toContain('web_fetch');
    expect(hint).not.toContain('http_probe');
  });

  it('icacls 完整性标签 ⇒ 明示只能用户执行，不给 HTTP', () => {
    const hint = buildWhitelistAlternativesHint('icacls');
    expect(hint).toContain('只能由');
    expect(hint).toContain('不要重试');
    expect(hint).not.toContain('web_fetch');
    expect(hint).not.toContain('http_probe');
  });

  it('curl（网络类）⇒ 保留 web_fetch / http_probe 替代', () => {
    const hint = buildWhitelistAlternativesHint('curl');
    expect(hint).toContain('web_fetch');
    expect(hint).toContain('http_probe');
    expect(hint).toContain('saveToFile');
  });

  it('未知命令（reg query）⇒ 不给 HTTP，给 tool_search 入口', () => {
    const hint = buildWhitelistAlternativesHint('reg');
    expect(hint).not.toContain('web_fetch');
    expect(hint).not.toContain('http_probe');
    expect(hint).toContain('tool_search');
  });

  it('集成：attrib 预检回执不再出现 HTTP 示例', () => {
    const block = previewBashApproval({
      command: 'attrib output\\*县级供电局*.docx output\\_cleanup_drafts.py',
    });
    expect(block).not.toBeNull();
    expect(block?.message).toContain('不在允许列表中');
    expect(block?.message).not.toContain('web_fetch');
    expect(block?.message).not.toContain('http_probe');
  });
});

describe('B20 P2-5：脚本失败必须非 0 退出的提示词约定', () => {
  it('toolUse 段落明确清理/验收脚本部分失败须非 0 退出且禁止吞异常退出 0', async () => {
    const sections = await collectSections();
    const toolUse = sections.find(
      (section) => section.id === 'section:toolUse'
    );
    expect(toolUse?.text).toBeDefined();
    expect(toolUse?.text).toContain('非 0 退出');
    expect(toolUse?.text).toContain('sys.exit(1)');
    expect(toolUse?.text).toContain('禁止吞掉异常后仍退出 0');
    expect(toolUse?.text).toContain('stderr');
  });
});
