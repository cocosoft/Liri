/**
 * Agent cron 工具 — Phase 0 / Task 0-1 统一入口行为
 *
 * 通过 `LIRI_DATA_DIR` 隔离临时库，验证工具与 HTTP/CLI 共用 CronService 语义：
 * - cron_create 支持 timezone，at 生成一次性 once，非法表达式失败不落库；
 * - cron_list 返回真实任务；cron_stop pause/resume 与 state/enabled 同步；
 * - cron_delete 删除任务。
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const dataDir = mkdtempSync(join(tmpdir(), 'cron-tools-'));
const oldDataDir = process.env.LIRI_DATA_DIR;

beforeAll(() => {
  process.env.LIRI_DATA_DIR = dataDir;
});

afterAll(() => {
  if (oldDataDir === undefined) delete process.env.LIRI_DATA_DIR;
  else process.env.LIRI_DATA_DIR = oldDataDir;
  rmSync(dataDir, {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 50,
  });
});

const {
  CronCreateTool,
  CronListTool,
  CronStopTool,
  CronDeleteTool,
  createCronFamilyTool,
} = await import('@openliri/tool-task');
const { CronJobStore } = await import('@openliri/tasks/cron/CronJobStore');
const { resolveDbPath } = await import('@openliri/infra/environment');

const context = {
  sessionId: 'session-cron-tools',
  options: { querySource: 'web' },
  abortController: new AbortController(),
} as never;

async function readJobs() {
  const store = new CronJobStore(resolveDbPath());
  await store.init();
  try {
    return await store.loadJobs();
  } finally {
    await store.close();
  }
}

describe('Agent cron 工具（统一 CronService）', () => {
  test('cron_create：cron 表达式 + timezone 落库并计算 nextRunAt', async () => {
    const tool = CronCreateTool.create();
    const result = await tool.execute!(
      {
        name: 'utc-daily',
        prompt: 'daily check',
        expression: '0 9 * * *',
        schedule_mode: 'cron',
        timezone: 'UTC',
      },
      context
    );
    expect(result.success).toBe(true);
    const data = result.data as { id: string; nextRunAt?: string };
    expect(data.id).toBeDefined();
    expect(data.nextRunAt).toBeDefined();
    const job = (await readJobs()).find((j) => j.id === data.id);
    expect(job?.schedule.kind).toBe('cron');
    expect(job?.schedule.tz).toBe('UTC');
    expect(job?.target).toEqual({
      kind: 'session',
      sessionId: 'session-cron-tools',
    });
  });

  test('cron_create：at 生成一次性 once（repeat.times=1）', async () => {
    const tool = CronCreateTool.create();
    const result = await tool.execute!(
      {
        name: 'once-at',
        prompt: 'one shot',
        schedule_mode: 'at',
        at_hour: '09',
        at_minute: '30',
        timezone: 'UTC',
      },
      context
    );
    expect(result.success).toBe(true);
    const id = (result.data as { id: string }).id;
    const job = (await readJobs()).find((j) => j.id === id);
    expect(job?.schedule.kind).toBe('once');
    expect(job?.schedule.runAt).toBeDefined();
    expect(job?.repeat.times).toBe(1);
    expect(job?.nextRunAt).toBe(job?.schedule.runAt);
  });

  test('cron_create：非法表达式失败且不落库', async () => {
    const before = (await readJobs()).length;
    const tool = CronCreateTool.create();
    const result = await tool.execute!(
      {
        name: 'bad',
        prompt: 'p',
        expression: 'not a cron',
        schedule_mode: 'cron',
      },
      context
    );
    expect(result.success).toBe(false);
    expect((await readJobs()).length).toBe(before);
  });

  test('子代理（subagentDepth>0）调用 cron 工具一律拒绝', async () => {
    const subContext = {
      sessionId: 'session-cron-tools',
      options: { querySource: 'web' },
      abortController: new AbortController(),
      subagentDepth: 1,
    } as never;
    const tools = [
      {
        tool: CronCreateTool.create(),
        input: { name: 'x', prompt: 'p', expression: '0 9 * * *' },
      },
      { tool: CronListTool.create(), input: {} },
      { tool: CronStopTool.create(), input: { id: 'x', action: 'pause' } },
      { tool: CronDeleteTool.create(), input: { id: 'x' } },
    ];
    for (const { tool, input } of tools) {
      const result = await tool.execute!(input, subContext);
      expect(result.success).toBe(false);
      expect(String(result.error ?? '').toLowerCase()).toContain('subagent');
    }
  });

  test('工具描述包含显式用户授权约束（对标 DSH）', () => {
    const createDesc = CronCreateTool.create().description ?? '';
    const familyDesc = createCronFamilyTool().description ?? '';
    expect(createDesc).toContain("user's explicit request");
    expect(familyDesc).toContain("user's explicit request");
  });

  test('cron_list / cron_stop / cron_delete 走统一状态与持久化', async () => {
    const created = await CronCreateTool.create().execute!(
      {
        name: 'lifecycle',
        prompt: 'p',
        expression: '0 9 * * *',
        schedule_mode: 'cron',
        timezone: 'UTC',
      },
      context
    );
    const id = (created.data as { id: string }).id;

    const listed = await CronListTool.create().execute!({}, context);
    expect(listed.success).toBe(true);
    expect(
      (listed.data as { jobs: Array<{ id: string }> }).jobs.some(
        (j) => j.id === id
      )
    ).toBe(true);

    const paused = await CronStopTool.create().execute!(
      { id, action: 'pause' },
      context
    );
    expect(paused.success).toBe(true);
    let job = (await readJobs()).find((j) => j.id === id);
    expect(job?.state).toBe('paused');
    expect(job?.enabled).toBe(false);
    expect(job?.nextRunAt).toBeUndefined();

    const resumed = await CronStopTool.create().execute!(
      { id, action: 'resume' },
      context
    );
    expect(resumed.success).toBe(true);
    job = (await readJobs()).find((j) => j.id === id);
    expect(job?.state).toBe('scheduled');
    expect(job?.enabled).toBe(true);
    expect(job?.nextRunAt).toBeDefined();

    const deleted = await CronDeleteTool.create().execute!({ id }, context);
    expect(deleted.success).toBe(true);
    expect((await readJobs()).some((j) => j.id === id)).toBe(false);
  });
});
