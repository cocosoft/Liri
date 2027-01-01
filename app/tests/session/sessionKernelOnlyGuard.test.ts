import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '../../..');
const read = (relative: string) =>
  readFileSync(join(root, relative), 'utf-8');

describe('金丝雀双轨退役防回归门禁', () => {
  test('生产 canary 策略模块已删除，内核运行时无策略/回退分支', () => {
    expect(
      existsSync(
        join(
          root,
          'packages/service/src/session/kernel/SessionCanaryPolicy.ts'
        )
      )
    ).toBe(false);

    const provider = read('app/src/chat/manager/kernelRuntimeProvider.ts');
    expect(provider).not.toMatch(
      /SessionCanaryPolicy|disableList|session-kernel-canary\.json|FACT_SOURCE_LEGACY|getKernelDisabledSessionIds/
    );

    const runtime = read(
      'packages/service/src/session/kernel/KernelSessionRuntime.ts'
    );
    expect(runtime).not.toMatch(
      /SessionCanary|disableList|FACT_SOURCE_LEGACY|router\.decide/
    );
  });

  test('启动链不再执行旧会话迁移（旧数据直接清理）', () => {
    const init = read('app/src/entrypoints/initDeferredPrefetches.ts');
    expect(init).not.toContain('runStartupOneWayMigration');
    expect(
      existsSync(join(root, 'app/src/entrypoints/sessionStartupMigration.ts'))
    ).toBe(false);
  });
});
