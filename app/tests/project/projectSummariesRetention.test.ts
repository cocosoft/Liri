import { describe, it, expect, afterAll, spyOn } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SessionSummarizer } from '../../src/chat/services/SessionSummarizer';
import { ProjectItemStore } from '@modules/workspace/ProjectItemStore';

const dataDir = join(
  tmpdir(),
  `project-summaries-retention-${Date.now()}-${Math.random().toString(16).slice(2)}`
);
const previousDataDir = process.env.LIRI_DATA_DIR;

afterAll(() => {
  if (previousDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = previousDataDir;
  try {
    rmSync(dataDir, { force: true, recursive: true });
  } catch {
    /* 清理失败不阻断 */
  }
});

describe('项目摘要 items.db 保留上限', () => {
  it('裁剪后删除旧 summary 行，维持 50 条上限', async () => {
    process.env.LIRI_DATA_DIR = dataDir;
    const projectId = `p-summary-retention-${Date.now()}`;
    const oldTime = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const store = new ProjectItemStore(projectId);
    try {
      await store.initialize();
      for (let i = 0; i < 50; i++) {
        const sessionId = `s${String(i).padStart(2, '0')}`;
        await store.upsert({
          id: sessionId,
          projectId,
          kind: 'context',
          type: 'summary',
          title: `old ${i}`,
          content: JSON.stringify({
            sessionId,
            summary: `旧摘要 ${i}`,
            messageCount: 3,
            createdAt: oldTime,
          }),
          createdAt: oldTime,
          updatedAt: oldTime,
        });
      }
    } finally {
      await store.close().catch(() => {});
    }

    const summarizer = new SessionSummarizer(() => undefined);
    await summarizer.summarize(
      {
        id: 's50',
        metadata: { projectId },
        messages: [
          { role: 'assistant', content: '历史消息' },
          { role: 'assistant', content: '历史消息' },
          { role: 'user', content: '请帮我统计本季度报表' },
        ],
      } as never,
      { role: 'assistant', content: '好的，已生成统计结果' } as never
    );

    const verify = new ProjectItemStore(projectId);
    try {
      await verify.initialize();
      const summaries = (await verify.list('context')).filter(
        (i) => i.type === 'summary'
      );
      expect(summaries).toHaveLength(50);
      expect(summaries.map((s) => s.id)).not.toContain('s00');
      expect(summaries.map((s) => s.id)).toContain('s50');
    } finally {
      await verify.close().catch(() => {});
    }
  });

  it('summaries.json 损坏且备份失败时不覆盖原文件', async () => {
    process.env.LIRI_DATA_DIR = dataDir;
    const projectId = `p-summary-corrupt-${Date.now()}`;
    const projDir = join(dataDir, 'projects', projectId);
    mkdirSync(projDir, { recursive: true });
    const summariesPath = join(projDir, 'summaries.json');
    writeFileSync(summariesPath, 'not-json', 'utf8');
    const fixedNow = 1766800000001;
    mkdirSync(`${summariesPath}.corrupt-${fixedNow}.bak`, {
      recursive: true,
    });

    const nowSpy = spyOn(Date, 'now').mockReturnValue(fixedNow);
    try {
      const summarizer = new SessionSummarizer(() => undefined);
      await summarizer.summarize(
        {
          id: 's-corrupt',
          metadata: { projectId },
          messages: [
            { role: 'assistant', content: '历史消息' },
            { role: 'assistant', content: '历史消息' },
            { role: 'user', content: '请帮我分析销售数据' },
          ],
        } as never,
        { role: 'assistant', content: '好的，已生成分析结果' } as never
      );
      expect(readFileSync(summariesPath, 'utf8')).toBe('not-json');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('非法 projectId 直接跳过，不在项目目录外写入摘要', async () => {
    process.env.LIRI_DATA_DIR = dataDir;
    const evilName = `evil-summary-${Date.now()}`;
    const evilId = `../${evilName}`;
    const outsideDir = join(dataDir, evilName);
    const summarizer = new SessionSummarizer(() => undefined);
    await summarizer.summarize(
      {
        id: 's-evil',
        metadata: { projectId: evilId },
        messages: [
          { role: 'assistant', content: '历史消息' },
          { role: 'assistant', content: '历史消息' },
          { role: 'user', content: '请帮我分析销售数据' },
        ],
      } as never,
      { role: 'assistant', content: '好的，已生成分析结果' } as never
    );
    expect(existsSync(outsideDir)).toBe(false);
    expect(existsSync(join(outsideDir, 'summaries.json'))).toBe(false);
  });
});
