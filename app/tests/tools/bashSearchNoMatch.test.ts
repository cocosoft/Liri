// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * P3（2026-11-04，前端会话跟踪）：`findstr`/`grep` 的"无匹配"（exit 1 + 双空）判定。
 *
 * 真机会话实证：`dir /b /s /ad 2>nul | findstr /i "mario"` 被判 `bash: execute_error`
 * ⇒ 计入 `all-tools-failed`（3 次触发熔断）。本文件钉住判据的**收窄边界**：
 * 只有「exit 恰为 1 + stdout/stderr 均空 + 末段是检索命令 + 末段无输出重定向」才算无匹配。
 */
import { afterAll, describe, it, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  hasExistingSearchFileTarget,
  isSearchNoMatch,
} from '@openliri/tool-runtime/bash/searchNoMatch';

describe('isSearchNoMatch：检索无匹配判定', () => {
  it('真机形态（cmd 管道 + findstr 无匹配）⇒ true', () => {
    expect(
      isSearchNoMatch({
        command: 'dir /b /s /ad 2>nul | findstr /i "mario" ',
        exitCode: 1,
        stdout: '',
        stderr: '',
      })
    ).toBe(true);
  });

  it('管道识别；**无管道时不判无匹配**（无法区分缺文件）', () => {
    expect(
      isSearchNoMatch({ command: 'ls -R | grep mario', exitCode: 1 })
    ).toBe(true);
    expect(isSearchNoMatch({ command: 'grep foo file.txt', exitCode: 1 })).toBe(
      false
    );
    expect(isSearchNoMatch({ command: 'rg "pattern"', exitCode: 1 })).toBe(
      false
    );
  });

  it('多级管道只看最后一段（末段是检索命令 ⇒ true）', () => {
    expect(
      isSearchNoMatch({
        command: 'git status --short | awk "{print $2}" | select-string x',
        exitCode: 1,
      })
    ).toBe(true);
  });

  it('.exe 后缀与前导引号不影响识别', () => {
    expect(
      isSearchNoMatch({
        command: 'type a.txt | "findstr.exe" /i mario',
        exitCode: 1,
      })
    ).toBe(true);
  });

  it('有 stdout / stderr ⇒ 不是"无匹配"（false）', () => {
    expect(
      isSearchNoMatch({
        command: 'ls | grep foo',
        exitCode: 1,
        stdout: 'foo.txt',
      })
    ).toBe(false);
    expect(
      isSearchNoMatch({
        command: 'ls | grep foo',
        exitCode: 1,
        stderr: 'grep: error',
      })
    ).toBe(false);
  });

  it('退出码非 1（2+ 是语法/IO 错误）⇒ false', () => {
    expect(isSearchNoMatch({ command: 'ls | grep foo', exitCode: 2 })).toBe(
      false
    );
    expect(isSearchNoMatch({ command: 'ls | grep foo', exitCode: 0 })).toBe(
      false
    );
    expect(isSearchNoMatch({ command: 'ls | grep foo' })).toBe(false);
  });

  it('末段不是检索命令 ⇒ false（普通命令的 exit 1 仍是失败）', () => {
    expect(isSearchNoMatch({ command: 'dir /b /s', exitCode: 1 })).toBe(false);
    expect(
      isSearchNoMatch({ command: 'bun test && echo ok', exitCode: 1 })
    ).toBe(false);
    expect(isSearchNoMatch({ command: '', exitCode: 1 })).toBe(false);
  });

  it('末段带输出重定向 ⇒ false（"无匹配"与"写进文件"不可区分）', () => {
    expect(
      isSearchNoMatch({
        command: 'findstr /i mario *.txt > out.txt',
        exitCode: 1,
      })
    ).toBe(false);
  });
});

// ─── 2026-12-01（真机 `session_mx4fjfgf793972603c`）：Windows `find /c` 计数为 0 ───
describe('Windows `find /c` 计数为 0 ⇒ 无匹配（stdout 为 "0"，非双空）', () => {
  it('单段：exit=1 + stdout=0 ⇒ true', () => {
    expect(
      isSearchNoMatch({
        command: 'git ls-files 01_work archive | find /c /v ""',
        exitCode: 1,
        stdout: '0',
        stderr: '',
      })
    ).toBe(true);
  });

  it('复合命令：取 stdout 末行（前段输出不影响）', () => {
    expect(
      isSearchNoMatch({
        command:
          'git ls-files | find /c /v "" & echo --- & git ls-files | findstr x | find /c /v ""',
        exitCode: 1,
        stdout: '6465\n---\n0',
      })
    ).toBe(true);
  });

  // 2026-12-07（近期会话）：`2>nul` 是 stderr 丢弃，不是"结果写文件"；
  // 旧实现把 `>` 一票否决 ⇒ 计数 0 仍被判失败。
  it('`2>nul` 丢弃 stderr 不影响计数判定 ⇒ true', () => {
    expect(
      isSearchNoMatch({
        command: 'git ls-files logs 2>nul | find /c /v ""',
        exitCode: 1,
        stdout: '0',
        stderr: '',
      })
    ).toBe(true);
  });

  it('结果重定向到文件（> out.txt）仍 ⇒ false', () => {
    expect(
      isSearchNoMatch({
        command: 'git ls-files | find /c /v "" > out.txt',
        exitCode: 1,
        stdout: '0',
        stderr: '',
      })
    ).toBe(false);
  });

  it('计数非 0（有匹配）⇒ false', () => {
    expect(
      isSearchNoMatch({
        command: 'git ls-files | find /c /v ""',
        exitCode: 1,
        stdout: '3',
      })
    ).toBe(false);
  });

  it('POSIX find（无 /c）⇒ false', () => {
    expect(
      isSearchNoMatch({ command: 'find . -name x', exitCode: 1, stdout: '0' })
    ).toBe(false);
  });

  it('stderr 非空 ⇒ false（不掩盖真实报错）', () => {
    expect(
      isSearchNoMatch({
        command: 'git ls-files | find /c /v ""',
        exitCode: 1,
        stdout: '0',
        stderr: 'err',
      })
    ).toBe(false);
  });
});

// ─── 2026-12-01（真机 `session_mx4i9atd1e3c6549a5`）：复合命令逐段判定 ───
describe('复合命令：所有段均为只读检索/列举/echo/git 只读 ⇒ 无匹配', () => {
  it('git diff + findstr 无未跟踪 + git stash list（中间段 exit 1）⇒ true', () => {
    expect(
      isSearchNoMatch({
        command:
          'git diff --stat && echo ---STAGED--- && git status --porcelain | findstr /B "??" && echo ---STASH--- && git stash list',
        exitCode: 1,
        stdout: 'app/src/x.ts | 3 +-',
        stderr: '',
      })
    ).toBe(true);
  });

  it('多段 dir / echo ⇒ true', () => {
    expect(
      isSearchNoMatch({
        command: 'dir /b packages; echo --packages--; dir /b app; echo --app--',
        exitCode: 1,
        stdout: 'buddy\nchannels',
        stderr: '',
      })
    ).toBe(true);
  });

  it('含写操作段 ⇒ 仍判失败（false）', () => {
    expect(
      isSearchNoMatch({
        command: 'git status | findstr x && rm -rf build',
        exitCode: 1,
        stdout: 'x',
      })
    ).toBe(false);
    expect(
      isSearchNoMatch({
        command: 'git ls-files | find /c /v "" ; del /q out.txt',
        exitCode: 1,
        stdout: '0',
      })
    ).toBe(false);
  });

  it('stderr 非空 ⇒ 不判无匹配', () => {
    expect(
      isSearchNoMatch({
        command: 'dir /b a; dir /b b',
        exitCode: 1,
        stderr: '拒绝访问',
      })
    ).toBe(false);
  });
});

// ─── 2026-11-09（会话 `session_mw8fwx3a48ba9e07f9`）：无管道 + 目标文件存在 ───
describe('无管道 + 目标文件存在 ⇒ 同样判「无匹配」', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bash-no-match-'));
  mkdirSync(join(dir, 'tests'), { recursive: true });
  writeFileSync(join(dir, 'tests', 'run-tests.mjs'), '// fixture\n', 'utf-8');
  const sep = process.platform === 'win32' ? '\\' : '/';
  const existing = `cd /d "${dir}" && findstr /n /c:"相机只向右推进" tests${sep}run-tests.mjs`;
  const missing = `cd /d "${dir}" && findstr /n /c:"x" tests${sep}missing.mjs`;

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('#1894：findstr /s 递归搜索已存在目录 ⇒ 无匹配成立', () => {
    const recursive = `findstr /s /n /i /c:"maxVisible" "${dir}"`;
    expect(hasExistingSearchFileTarget(recursive, dir)).toBe(true);
    expect(
      isSearchNoMatch({
        command: recursive,
        exitCode: 1,
        stdout: '',
        stderr: '',
        hasExistingFileTarget: hasExistingSearchFileTarget(recursive, dir),
      })
    ).toBe(true);
    // 非递归搜索目录仍 fail-closed（grep 不带 -r 不能把目录当有效目标）
    const nonRecursive = `grep "maxVisible" "${dir}"`;
    expect(hasExistingSearchFileTarget(nonRecursive, dir)).toBe(false);
  });

  it('文件存在 ⇒ 有"存在"证据 + exit 1 双空 ⇒ 无匹配', () => {
    const exists = hasExistingSearchFileTarget(existing, dir);
    expect(exists).toBe(true);
    expect(
      isSearchNoMatch({
        command: existing,
        exitCode: 1,
        stdout: '',
        stderr: '',
        hasExistingFileTarget: exists,
      })
    ).toBe(true);
  });

  it('不带"文件存在"证据 ⇒ 维持旧口径（false）', () => {
    expect(isSearchNoMatch({ command: existing, exitCode: 1 })).toBe(false);
  });

  it('文件不存在 ⇒ 不判无匹配（缺文件仍是失败）', () => {
    expect(hasExistingSearchFileTarget(missing, dir)).toBe(false);
    expect(
      isSearchNoMatch({
        command: missing,
        exitCode: 1,
        stdout: '',
        stderr: '',
        hasExistingFileTarget: false,
      })
    ).toBe(false);
  });

  it('非检索命令 ⇒ false（普通命令 exit 1 仍是失败）', () => {
    expect(
      hasExistingSearchFileTarget(
        `cd /d "${dir}" && node tests${sep}run-tests.mjs`,
        dir
      )
    ).toBe(false);
  });

  // 2026-12-06（会话 `session_mxbt7dyl9a56812e89`）：环境变量/通配符目标也要能证明"存在"
  it('环境变量路径 ⇒ 展开后探测存在', () => {
    process.env['LIRI_NO_MATCH_DIR'] = dir;
    try {
      expect(
        hasExistingSearchFileTarget(
          `findstr /n /c:"x" "%LIRI_NO_MATCH_DIR%${sep}tests${sep}run-tests.mjs"`,
          dir
        )
      ).toBe(true);
    } finally {
      delete process.env['LIRI_NO_MATCH_DIR'];
    }
  });

  it('通配符目标 ⇒ 所在目录存在即可证明（无匹配是事实结果）', () => {
    expect(
      hasExistingSearchFileTarget(
        `findstr /n /c:"x" "${dir}${sep}tests${sep}*.mjs"`,
        dir
      )
    ).toBe(true);
    expect(
      hasExistingSearchFileTarget(
        `findstr /n /c:"x" "${dir}${sep}missing${sep}*.mjs"`,
        dir
      )
    ).toBe(false);
  });
});
