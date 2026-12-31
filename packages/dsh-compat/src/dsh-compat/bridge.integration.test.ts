import { describe, expect, test } from 'bun:test';

import { DshBridgeSession, ensureBridgeBundle } from './bridgeSession';
import { createLiriDshTools } from './dshToolAdapter';
import { resolveDshRuntimePaths } from './runtimePaths';

const dataRoot = process.env.LIRI_DSH_IT_DATA_ROOT?.trim() ?? '';
const profileName = process.env.LIRI_DSH_IT_PROFILE?.trim() || 'liri';
const expectTool = process.env.LIRI_DSH_IT_EXPECT_TOOL?.trim() ?? '';
const integrationTest = dataRoot ? test : test.skip;

describe('DSH bridge integration (env-gated)', () => {
  integrationTest(
    'starts embedded DSH with bridge bundle, snapshots tools and calls fixture tool',
    async () => {
      const paths = resolveDshRuntimePaths({ dataRoot, profileName });
      await ensureBridgeBundle(paths);
      const session = new DshBridgeSession({
        paths,
        startupTimeoutMs: 60000,
        bridgeInfoTimeoutMs: 15000,
      });
      try {
        const client = await session.start();
        expect((await client.getEndpointStatus()).ok).toBe(true);
        const snapshot = await client.snapshot();
        expect(Array.isArray(snapshot.tools)).toBe(true);
        expect(Array.isArray(snapshot.skills)).toBe(true);
        if (expectTool) {
          const descriptor = snapshot.tools.find(
            (tool) => tool.name === expectTool
          );
          expect(descriptor !== undefined).toBe(true);
          const result = await client.callTool(expectTool, {
            message: 'hello',
          });
          expect(result.isError).toBe(false);
          expect(JSON.stringify(result.content)).toContain('pong:hello');
          const liriTools = createLiriDshTools(snapshot.tools, client);
          const liriTool = liriTools.find(
            (tool) => tool.name === `dsh__${expectTool}`
          );
          expect(liriTool !== undefined).toBe(true);
          const liriResult = (await liriTool!.execute(
            { message: 'hello' },
            {}
          )) as { success: boolean; output?: string };
          expect(liriResult.success).toBe(true);
          expect(String(liriResult.output)).toContain('pong:hello');
        }
        expect(
          JSON.stringify(session.getSupervisor()?.getLogs() ?? [])
        ).not.toContain('LIRI_DSH_BRIDGE_TOKEN');
      } finally {
        await session.stop();
      }
    },
    120000
  );
});
