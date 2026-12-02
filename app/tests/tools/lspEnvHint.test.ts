// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `lspEnvHint`（B1 / INV-EC-A4，2026-12-02）。
 *
 * 锁定三件事：
 * ① 缺 language server 特征的消息 ⇒ 追加可照抄的安装/检查命令；
 * ② 非 TS/JS 语言 ⇒ 只给通用指引（不谎报具体命令）；
 * ③ 其它错误 ⇒ **不追加**（不猜、不掩盖原错误）。
 */

import { describe, expect, it } from 'bun:test';
import { lspEnvHint } from '@openliri/tool-code';

describe('lspEnvHint：环境阻塞的可行动提示', () => {
  it('工作区解析不到 typescript ⇒ 提示在工作区安装（不是 npm -g）', () => {
    const hint = lspEnvHint(
      'Could not find a valid TypeScript installation',
      'typescript'
    );
    expect(hint).toContain('npm i -D typescript');
    expect(hint).not.toContain('npm i -g typescript-language-server');
  });

  it('缺 server（ENOENT）⇒ 给安装 server 与检查命令', () => {
    const hint = lspEnvHint(
      'spawn npx ENOENT: typescript-language-server not found',
      'typescript'
    );
    expect(hint).toContain('npm i -g typescript-language-server typescript');
    expect(hint).toContain('npx typescript-language-server --version');
  });

  it('其它语言缺 server ⇒ 通用指引（不写具体命令）', () => {
    const hint = lspEnvHint('spawn gopls ENOENT', 'go');
    expect(hint).toContain('按 LSP 文档安装该语言的 language server');
    expect(hint).not.toContain('typescript-language-server');
  });

  it('无关错误 ⇒ 不追加提示', () => {
    expect(
      lspEnvHint('LSP request timed out after 5000ms: hover', 'typescript')
    ).toBe('');
  });
});
