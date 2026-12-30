/**
 * CronService repeat 边界校验回归（issue #2319）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CronService } from '@openliri/tasks/cron/CronService';

const dirs: string[] = [];
const services: CronService[] = [];
afterEach(async () => {
  while (services.length)
    await services
      .pop()!
      .close()
      .catch(() => {});
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

async function makeService(): Promise<CronService> {
  const dir = mkdtempSync(join(tmpdir(), 'cron-repeat-bounds-'));
  dirs.push(dir);
  const service = await CronService.open(join(dir, 'cron.db'));
  services.push(service);
  return service;
}

describe('CronService repeat 边界（issue #2319）', () => {
  it('创建拒绝 times<=0 与 completed>times / exhausted scheduled', async () => {
    const service = await makeService();
    for (const repeat of [
      { times: 0, completed: 0 },
      { times: -1, completed: 0 },
      { times: 1, completed: 2 },
      { times: 1, completed: 1 },
    ]) {
      await expect(
        service.create({
          name: 'bad',
          prompt: 'p',
          expression: '0 9 * * *',
          repeat,
        })
      ).rejects.toMatchObject({ code: 'cron/input-invalid' });
    }
    const ok = await service.create({
      name: 'ok',
      prompt: 'p',
      expression: '0 9 * * *',
      repeat: { times: 2, completed: 0 },
    });
    expect(ok.repeat).toEqual({ times: 2, completed: 0 });
  });

  it('更新拒绝 completed>times 与已耗尽任务保持 scheduled', async () => {
    const service = await makeService();
    const job = await service.create({
      name: 'upd',
      prompt: 'p',
      expression: '0 9 * * *',
      repeat: { times: 2, completed: 0 },
    });
    await expect(
      service.update(job.id, { repeat: { times: 1, completed: 2 } })
    ).rejects.toMatchObject({ code: 'cron/input-invalid' });
    await expect(
      service.update(job.id, { repeat: { times: 2, completed: 2 } })
    ).rejects.toMatchObject({ code: 'cron/input-invalid' });
    const still = await service.get(job.id);
    expect(still?.repeat).toEqual({ times: 2, completed: 0 });
  });
});
