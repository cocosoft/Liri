import { describe, expect, test } from 'bun:test';

import { ensureProfile } from './profileManager';
import { resolveDshRuntimePaths } from './runtimePaths';
import { DshRuntimeSupervisor } from './runtimeSupervisor';

const dataRoot = process.env.LIRI_DSH_IT_DATA_ROOT?.trim() ?? '';
const profileName = process.env.LIRI_DSH_IT_PROFILE?.trim() || 'liri';
const integrationTest = dataRoot ? test : test.skip;

describe('DSH runtime integration (env-gated)', () => {
  integrationTest(
    'starts managed DSH web profile, serves authenticated page, stops cleanly',
    async () => {
      const paths = resolveDshRuntimePaths({ dataRoot, profileName });
      await ensureProfile(paths);
      const supervisor = new DshRuntimeSupervisor({
        paths,
        startupTimeoutMs: 60000,
        stopTimeoutMs: 5000,
      });
      try {
        const info = await supervisor.start();
        expect(info.baseUrl).toBeTruthy();
        // 首次带 token 请求返回 303 + Set-Cookie，随后凭 cookie 访问页面。
        const exchange = await fetch(info.url, { redirect: 'manual' });
        expect(exchange.status).toBe(303);
        const cookie = exchange.headers.get('set-cookie')?.split(';')[0] ?? '';
        expect(cookie.length).toBeGreaterThan(0);
        const response = await fetch(`${info.baseUrl}/`, {
          headers: { cookie },
        });
        expect(response.status).toBe(200);
        const html = await response.text();
        expect(html).toContain('__DSH_BOOT__');
        expect(JSON.stringify(supervisor.getLogs())).not.toContain(info.token);
      } finally {
        await supervisor.stop();
      }
      expect(supervisor.getState().status).toBe('stopped');
    },
    90000
  );
});
