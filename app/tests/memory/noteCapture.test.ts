/**
 * Task 5（MVP）：轮末自动沉淀笔记 —— 门禁关闭零写入、显式信号才捕获、
 * 内容去重幂等、不覆盖手写笔记、密钥脱敏。
 */
import { describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  captureTurnNote,
  maybeCaptureTurnNotes,
} from '@openliri/hooks/postSampling/NoteCaptureHook';

function makeDirs(): {
  notesDir: string;
  quickNotesDir: string;
  cleanup: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), 'liri-note-capture-'));
  const notesDir = join(root, 'data', 'notebooks');
  const quickNotesDir = join(root, 'knowledge', 'quick-notes');
  mkdirSync(notesDir, { recursive: true });
  mkdirSync(quickNotesDir, { recursive: true });
  return {
    notesDir,
    quickNotesDir,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe('轮末自动沉淀笔记（Task 5 MVP）', () => {
  it('门禁关闭（默认）⇒ 零写入', async () => {
    const dirs = makeDirs();
    try {
      const result = await captureTurnNote(
        {
          userContent: '记一下：以后都用 bun 管理依赖',
          assistantContent: '好的',
          sessionId: 's-disabled',
        },
        {
          enabled: false,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
        }
      );
      expect(result.captured).toBe(false);
      expect(result.reason).toBe('disabled');
      expect(readdirSync(dirs.notesDir)).toHaveLength(0);
    } finally {
      dirs.cleanup();
    }
  });

  it('显式信号 ⇒ 写入带来源/作用域/会话的 Markdown 笔记；重复内容幂等跳过', async () => {
    const dirs = makeDirs();
    try {
      const input = {
        userContent: '记一下：以后都用 bun 管理依赖，避免 lockfile 漂移。',
        assistantContent: '好的，已记录。',
        sessionId: 's-1',
      };
      const first = await captureTurnNote(input, {
        enabled: true,
        notesDir: dirs.notesDir,
        quickNotesDir: dirs.quickNotesDir,
      });
      expect(first.captured).toBe(true);
      expect(first.path).toBeTruthy();
      const written = readFileSync(first.path!, 'utf8');
      expect(written).toContain('source: "auto-memory"');
      expect(written).toContain('scope: "session"');
      expect(written).toContain('savedFrom: "s-1"');
      expect(written).toContain('bun 管理依赖');

      const second = await captureTurnNote(input, {
        enabled: true,
        notesDir: dirs.notesDir,
        quickNotesDir: dirs.quickNotesDir,
      });
      expect(second.captured).toBe(false);
      expect(second.reason).toBe('duplicate');
      expect(readdirSync(dirs.notesDir)).toHaveLength(1);
    } finally {
      dirs.cleanup();
    }
  });

  it('不覆盖手写笔记（同名已存在时跳过错写）', async () => {
    const dirs = makeDirs();
    try {
      const existing = join(dirs.notesDir, 'hand-written.md');
      writeFileSync(existing, '# 手写笔记\nmanual content', 'utf8');
      const result = await captureTurnNote(
        {
          userContent: '记一下：手写笔记',
          assistantContent: 'ok',
          sessionId: 's-2',
        },
        {
          enabled: true,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
        }
      );
      expect(result.captured).toBe(true);
      expect(readFileSync(existing, 'utf8')).toBe('# 手写笔记\nmanual content');
    } finally {
      dirs.cleanup();
    }
  });

  it('无捕获信号 ⇒ 不写文件', async () => {
    const dirs = makeDirs();
    try {
      const result = await captureTurnNote(
        {
          userContent: '今天天气怎么样？',
          assistantContent: '晴，25 度。',
          sessionId: 's-3',
        },
        {
          enabled: true,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
        }
      );
      expect(result.captured).toBe(false);
      expect(result.reason).toBe('no-signal');
      expect(readdirSync(dirs.notesDir)).toHaveLength(0);
    } finally {
      dirs.cleanup();
    }
  });

  it('同目录并发捕获同一内容只落一条（目录内串行锁 + 去重）', async () => {
    const dirs = makeDirs();
    try {
      const input = {
        userContent: '记一下：并发捕获内容',
        assistantContent: 'ok',
        sessionId: 's-5',
      };
      const results = await Promise.all([
        captureTurnNote(input, {
          enabled: true,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
        }),
        captureTurnNote(input, {
          enabled: true,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
        }),
      ]);
      expect(results.filter((r) => r.captured)).toHaveLength(1);
      expect(readdirSync(dirs.notesDir)).toHaveLength(1);
    } finally {
      dirs.cleanup();
    }
  });

  it('自动笔记超上限淘汰最旧，且永不淘汰手写笔记', async () => {
    const dirs = makeDirs();
    try {
      const manual = join(dirs.notesDir, 'manual.md');
      writeFileSync(manual, '# 手写\nkeep me', 'utf8');
      for (let i = 0; i < 3; i++) {
        const result = await captureTurnNote(
          {
            userContent: `记一下：自动笔记-${i}`,
            assistantContent: 'ok',
            sessionId: `s-${i}`,
          },
          {
            enabled: true,
            notesDir: dirs.notesDir,
            quickNotesDir: dirs.quickNotesDir,
            maxAutoNotes: 2,
          }
        );
        expect(result.captured).toBe(true);
        // 保证 savedAt 可排序（毫秒级）
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const files = readdirSync(dirs.notesDir);
      expect(files.length).toBe(3); // 2 自动 + 1 手写
      expect(files).toContain('manual.md');
      expect(readFileSync(manual, 'utf8')).toBe('# 手写\nkeep me');
      expect(files.some((f) => f.includes('自动笔记-0'))).toBe(false);
      expect(files.some((f) => f.includes('自动笔记-2'))).toBe(true);
    } finally {
      dirs.cleanup();
    }
  });

  it('同一会话多条内容整合为一条笔记（追加合并，不新增文件）', async () => {
    const dirs = makeDirs();
    try {
      const opts = {
        enabled: true,
        notesDir: dirs.notesDir,
        quickNotesDir: dirs.quickNotesDir,
      };
      const first = await captureTurnNote(
        {
          userContent: '记一下：会话要点一',
          assistantContent: 'a',
          sessionId: 's-cons',
        },
        opts
      );
      const second = await captureTurnNote(
        {
          userContent: '记一下：会话要点二',
          assistantContent: 'b',
          sessionId: 's-cons',
        },
        opts
      );
      expect(first.captured).toBe(true);
      expect(second.captured).toBe(true);
      expect(second.path).toBe(first.path);
      expect(second.consolidated).toBe(true);
      expect(readdirSync(dirs.notesDir)).toHaveLength(1);
      const raw = readFileSync(first.path!, 'utf8');
      expect(raw).toContain('会话要点一');
      expect(raw).toContain('会话要点二');
      expect((raw.match(/source: "auto-memory"/g) ?? []).length).toBe(1);
    } finally {
      dirs.cleanup();
    }
  });

  it('跨进程锁被占用时跳过（busy），释放后可正常捕获且不残留锁', async () => {
    const dirs = makeDirs();
    try {
      const lockPath = join(dirs.notesDir, '.capture.lock');
      writeFileSync(lockPath, '{}', 'utf8');
      const input = {
        userContent: '记一下：锁测试',
        assistantContent: 'ok',
        sessionId: 's-lock',
      };
      const busy = await captureTurnNote(input, {
        enabled: true,
        notesDir: dirs.notesDir,
        quickNotesDir: dirs.quickNotesDir,
        lockWaitMs: 30,
        lockRetryMs: 5,
      });
      expect(busy.captured).toBe(false);
      expect(busy.reason).toBe('busy');
      expect(readdirSync(dirs.notesDir)).toEqual(['.capture.lock']);

      rmSync(lockPath);
      const ok = await captureTurnNote(input, {
        enabled: true,
        notesDir: dirs.notesDir,
        quickNotesDir: dirs.quickNotesDir,
        lockWaitMs: 50,
        lockRetryMs: 5,
      });
      expect(ok.captured).toBe(true);
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      dirs.cleanup();
    }
  });

  it('陈旧跨进程锁可被回收并继续捕获', async () => {
    const dirs = makeDirs();
    try {
      const lockPath = join(dirs.notesDir, '.capture.lock');
      writeFileSync(lockPath, '{}', 'utf8');
      await new Promise((resolve) => setTimeout(resolve, 10));
      const ok = await captureTurnNote(
        {
          userContent: '记一下：陈旧锁',
          assistantContent: 'ok',
          sessionId: 's-stale-lock',
        },
        {
          enabled: true,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
          lockStaleMs: 1,
          lockWaitMs: 100,
          lockRetryMs: 5,
        }
      );
      expect(ok.captured).toBe(true);
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      dirs.cleanup();
    }
  });

  it('捕获前脱敏密钥；maybeCaptureTurnNotes 包装不抛错', async () => {
    const dirs = makeDirs();
    try {
      const result = await maybeCaptureTurnNotes(
        {
          userContent: '记一下：password: hunter2 token=abc123 这是约定',
          assistantContent: '好的',
          sessionId: 's-4',
        },
        {
          enabled: true,
          notesDir: dirs.notesDir,
          quickNotesDir: dirs.quickNotesDir,
        }
      );
      expect(result.captured).toBe(true);
      const written = readFileSync(result.path!, 'utf8');
      expect(written).not.toContain('hunter2');
      expect(written).not.toContain('abc123');
      expect(written).toContain('[REDACTED]');
    } finally {
      dirs.cleanup();
    }
  });
});
