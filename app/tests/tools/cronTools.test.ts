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
  CronViewTool,
  CronEditTool,
  CronRunTool,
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

async function expectedAppTimezone(): Promise<string> {
  const { getConfigValue } = await import('@openliri/infra/config');
  const { DEFAULT_TIMEZONE } = await import('@openliri/infra/constants');
  const configured = getConfigValue<unknown>('timezone');
  return typeof configured === 'string' && configured.trim()
    ? configured.trim()
    : DEFAULT_TIMEZONE;
}

describe('Agent cron 工具（统一 CronService）', () => {
  test('cron_create：cron 表达式落库并按应用时区计算 nextRunAt', async () => {
    const tool = CronCreateTool.create();
    const result = await tool.execute!(
      {
        name: 'utc-daily',
        prompt: 'daily check',
        expression: '0 9 * * *',
        schedule_mode: 'cron',
      },
      context
    );
    expect(result.success).toBe(true);
    const data = result.data as { id: string; nextRunAt?: string };
    expect(data.id).toBeDefined();
    expect(data.nextRunAt).toBeDefined();
    const job = (await readJobs()).find((j) => j.id === data.id);
    expect(job?.schedule.kind).toBe('cron');
    expect(job?.schedule.tz).toBe(await expectedAppTimezone());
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
      { tool: CronViewTool.create(), input: { id: 'x' } },
      { tool: CronEditTool.create(), input: { id: 'x', name: 'y' } },
      { tool: CronRunTool.create(), input: { id: 'x' } },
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

  test('cron 工具支持 Once at_date/at_second', async () => {
    const created = await CronCreateTool.create().execute!(
      {
        name: 'tool-at-date',
        prompt: 'p',
        schedule_mode: 'at',
        at_date: '2099-01-02',
        at_hour: '09',
        at_minute: '30',
        at_second: '45',
      },
      context
    );
    expect(created.success).toBe(true);
    const data = created.data as {
      id: string;
      schedule?: { runAt?: string };
    };
    const { localDateTimeToUtcMs } = await import('@openliri/infra/utils/cron');
    const tz = await expectedAppTimezone();
    const baseMs = localDateTimeToUtcMs(2099, 1, 2, 9, 30, tz);
    expect(data.schedule?.runAt).toBe(
      new Date((baseMs ?? 0) + 45_000).toISOString()
    );
  });

  test('cron_list 支持 status 过滤与 limit/offset 分页口径', async () => {
    const created = await CronCreateTool.create().execute!(
      {
        name: 'list-filter-target',
        prompt: 'p',
        expression: '0 9 * * *',
        timezone: 'UTC',
      },
      context
    );
    const id = (created.data as { id: string }).id;
    const paused = await CronStopTool.create().execute!(
      { id, action: 'pause' },
      context
    );
    expect(paused.success).toBe(true);

    const listed = await CronListTool.create().execute!(
      { status: 'paused', limit: 1, offset: 0 },
      context
    );
    expect(listed.success).toBe(true);
    const data = listed.data as {
      jobs: Array<{ id: string; state: string }>;
      count: number;
      total: number;
      limit: number;
      offset: number;
    };
    expect(data.limit).toBe(1);
    expect(data.offset).toBe(0);
    expect(data.count).toBe(1);
    expect(data.total).toBeGreaterThanOrEqual(1);
    expect(data.jobs[0]?.state).toBe('paused');
    expect(data.jobs.some((j) => j.id === id)).toBe(true);
  });

  test('cron_view / cron_edit：查看详情并按 expectedUpdatedAt 编辑，过期版本冲突', async () => {
    const created = await CronCreateTool.create().execute!(
      {
        name: 'view-edit',
        prompt: 'p',
        expression: '0 8 * * *',
        schedule_mode: 'cron',
        timezone: 'UTC',
      },
      context
    );
    const id = (created.data as { id: string }).id;

    const view = await CronViewTool.create().execute!({ id }, context);
    expect(view.success).toBe(true);
    const viewed = view.data as {
      id: string;
      name: string;
      schedule: { kind: string; expr?: string };
      updatedAt?: number;
    };
    expect(viewed.id).toBe(id);
    expect(viewed.name).toBe('view-edit');
    expect(viewed.schedule.kind).toBe('cron');
    expect(viewed.schedule.expr).toBe('0 8 * * *');
    expect(typeof viewed.updatedAt).toBe('number');

    const edited = await CronEditTool.create().execute!(
      {
        id,
        name: 'renamed',
        expression: '0 10 * * *',
        expected_updated_at: viewed.updatedAt,
      },
      context
    );
    expect(edited.success).toBe(true);
    let job = (await readJobs()).find((j) => j.id === id);
    expect(job?.name).toBe('renamed');
    expect(job?.schedule.expr).toBe('0 10 * * *');

    const conflict = await CronEditTool.create().execute!(
      { id, name: 'stale-writer', expected_updated_at: viewed.updatedAt },
      context
    );
    expect(conflict.success).toBe(false);
    expect(String(conflict.error ?? '')).toMatch(/冲突|版本/);
    job = (await readJobs()).find((j) => j.id === id);
    expect(job?.name).toBe('renamed');
  });

  test('cron_run：调度器未启动时如实失败（不假成功）', async () => {
    const created = await CronCreateTool.create().execute!(
      {
        name: 'run-now',
        prompt: 'p',
        expression: '0 9 * * *',
        timezone: 'UTC',
      },
      context
    );
    const id = (created.data as { id: string }).id;
    const result = await CronRunTool.create().execute!({ id }, context);
    if (!result.success) {
      expect(String(result.error ?? '')).toMatch(/调度器|未启动|unavailable/i);
    } else {
      // 若宿主机已启动调度器，则至少返回结构化结果且不修改计划
      const job = (await readJobs()).find((j) => j.id === id);
      expect(job?.nextRunAt).toBeDefined();
    }
  });
});
