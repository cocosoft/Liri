/**
 * INV-EC-O3（工具结果内容完整性）：shell 输出的**编码损坏 / 截断必须归因**。
 *
 * 缺陷形态（本文件锁定的回归点）：
 *  - Windows 上 `exec` 默认按 UTF-8 解码，而 `cmd`/`powershell` 的原生输出用控制台代码页
 *    （中文环境 936/GBK）⇒ 正文变成 `U+FFFD`（`�`），此前**直接以 success 进模型上下文**，
 *    模型把乱码当真实内容继续推理；
 *  - 软截断此前只有**行内文案**，结果层无 `truncated` / `metadata.contentIntegrity` 归因。
 *
 * 断言口径：① 损坏必须显式提示且**置顶**（正文可能不可读，不能放末尾）；② 归因结构化
 * （计数 / 受影响流 / 是否截断），不靠解析文案；③ 未损坏时**零打扰**；④ 各工具既有正文
 * 拼接形态（bash = `\n`，powershell = `\n[stderr]:\n`）不被归因改动顺带改变。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  REPLACEMENT_CHAR,
  composeShellOutputWithIntegrity,
} from '@openliri/tool-runtime/outputIntegrity';
import {
  applyBashOutputSoftTruncate,
  isBashOutputOverSoftLimit,
} from '@openliri/tool-runtime/bash/bashOutputTruncate';

describe('shell 输出完整性：干净输出零打扰', () => {
  it('stdout + stderr 原样拼接，无提示、无归因', () => {
    const { output, integrity } = composeShellOutputWithIntegrity({
      stdout: 'ok',
      stderr: 'warn: x',
      truncatedStreams: [],
    });

    expect(output).toBe('ok\nwarn: x');
    expect(integrity).toEqual({
      encodingDamaged: false,
      replacementCount: 0,
      damagedStreams: [],
      truncated: false,
    });
  });

  it('无 stderr 时不追加空行', () => {
    const { output } = composeShellOutputWithIntegrity({
      stdout: 'only stdout',
      stderr: '',
      truncatedStreams: [],
    });

    expect(output).toBe('only stdout');
  });

  it('powershell 的 stderr 段前缀保持原样（归因不改既有拼接形态）', () => {
    const { output } = composeShellOutputWithIntegrity({
      stdout: 'ok',
      stderr: 'bad',
      truncatedStreams: [],
      stderrPrefix: '\n[stderr]:\n',
    });

    expect(output).toBe('ok\n[stderr]:\nbad');
  });
});

describe('shell 输出完整性：编码损坏必须归因', () => {
  it('U+FFFD 触发置顶提示 + 计数 + 受影响流，且正文不被吞', () => {
    const stdout = `${REPLACEMENT_CHAR}${REPLACEMENT_CHAR} 文件名`;
    const stderr = `err ${REPLACEMENT_CHAR}`;
    const { output, integrity } = composeShellOutputWithIntegrity({
      stdout,
      stderr,
      truncatedStreams: [],
    });

    expect(integrity.encodingDamaged).toBe(true);
    expect(integrity.replacementCount).toBe(3);
    expect(integrity.damagedStreams).toEqual(['stdout', 'stderr']);
    // 置顶：乱码正文不可读，提示必须在模型读到正文之前出现
    expect(output.startsWith('[content integrity]')).toBe(true);
    // 给出可照抄的出路（EC-A4 同源口径），并明确「�」不是真实内容
    expect(output).toContain('chcp 65001');
    expect(output).toContain('file_read');
    expect(output).toContain('请勿据此下结论');
    // 正文逐字保留（检测不是改写）
    expect(output.endsWith(`${stdout}\n${stderr}`)).toBe(true);
  });

  it('只在 stderr 损坏时，受影响流只报 stderr', () => {
    const { integrity, output } = composeShellOutputWithIntegrity({
      stdout: 'clean',
      stderr: `bad ${REPLACEMENT_CHAR}`,
      truncatedStreams: [],
    });

    expect(integrity.damagedStreams).toEqual(['stderr']);
    expect(integrity.replacementCount).toBe(1);
    expect(output.startsWith('[content integrity]')).toBe(true);
  });
});

describe('shell 输出完整性：截断归因', () => {
  it('截断只置结构化标记，不叠加编码提示', () => {
    const { output, integrity } = composeShellOutputWithIntegrity({
      stdout: 'x',
      stderr: '',
      truncatedStreams: ['stdout'],
    });

    expect(integrity.truncated).toBe(true);
    expect(integrity.encodingDamaged).toBe(false);
    expect(output).toBe('x');
  });

  it('截断阈值判据与 `applyBashOutputSoftTruncate` 同源（未超限不误报）', () => {
    const small = 'x'.repeat(100 * 1024);
    expect(isBashOutputOverSoftLimit(small)).toBe(false);
    expect(applyBashOutputSoftTruncate(small, 'stdout')).toBe(small);

    const big = 'x'.repeat(300 * 1024);
    expect(isBashOutputOverSoftLimit(big)).toBe(true);
    expect(applyBashOutputSoftTruncate(big, 'stdout')).not.toBe(big);
  });

  it('CJK 按字节判定（`length*3` 快速路径不漏判）', () => {
    const cjk = '中'.repeat(120 * 1024); // ≈360KB > 200KB
    expect(isBashOutputOverSoftLimit(cjk)).toBe(true);
  });
});

/**
 * 接线断言（与 LRO-10 的空输出接线同风格）：纯函数测过了，还要证明**两个 shell 工具都接上了** ——
 * 否则将来删掉调用点时单测仍然全绿，而契约已经失效。
 */
describe('shell 输出完整性：两个 shell 工具的接线', () => {
  const read = (rel: string): string =>
    readFileSync(new URL(`../../../packages/${rel}`, import.meta.url), 'utf8');

  const BASH_SRC = read('tool-runtime/src/tool-runtime/bash/BashTool.ts');
  const PWSH_SRC = read(
    'tool-runtime/src/tool-runtime/PowerShellTool/PowerShellTool.ts'
  );

  it('BashTool：组装走同一实现，并按阈值模块判定截断', () => {
    expect(BASH_SRC).toContain('composeShellOutputWithIntegrity({');
    expect(BASH_SRC).toContain('isBashOutputOverSoftLimit(rawStdout)');
    expect(BASH_SRC).toContain('isBashOutputOverSoftLimit(rawStderr)');
    // 归因三件套：结构化 truncated 标记 + metadata.contentIntegrity + 归因日志
    expect(BASH_SRC).toContain('integrity.truncated ? { truncated: true }');
    expect(BASH_SRC).toContain('contentIntegrity: integrity');
    expect(BASH_SRC).toContain("logger.warn('bash: output_encoding_damaged'");
  });

  it('PowerShellTool：同型接线（含既有 stderr 前缀，不改正文形态）', () => {
    expect(PWSH_SRC).toContain('composeShellOutputWithIntegrity({');
    expect(PWSH_SRC).toContain("stderrPrefix: '\\n[stderr]:\\n'");
    expect(PWSH_SRC).toContain('contentIntegrity: integrity');
    expect(PWSH_SRC).toContain(
      "logger.warn('powershell: output_encoding_damaged'"
    );
  });
});
