import { describe, expect, test } from 'bun:test';

import { DshBridgeSession, ensureBridgeBundle } from './bridgeSession';
import { loadDshSkills } from './dshSkillAdapter';
import { createLiriDshTools } from './dshToolAdapter';
import { resolveDshRuntimePaths } from './runtimePaths';

const dataRoot = process.env.LIRI_DSH_IT_DATA_ROOT?.trim() ?? '';
const profileName = process.env.LIRI_DSH_IT_PROFILE?.trim() || 'liri';
const expectTool = process.env.LIRI_DSH_IT_EXPECT_TOOL?.trim() ?? '';
const expectSkill = process.env.LIRI_DSH_IT_EXPECT_SKILL?.trim() ?? '';
const expectMcpTool = process.env.LIRI_DSH_IT_EXPECT_MCP_TOOL?.trim() ?? '';
const expectDeniedTool =
  process.env.LIRI_DSH_IT_EXPECT_DENIED_TOOL?.trim() ?? '';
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
        expect(Array.isArray(snapshot.commands)).toBe(true);
        const prompt = await client.getPrompt();
        expect(Array.isArray(prompt.sections)).toBe(true);
        expect(Array.isArray(prompt.contexts)).toBe(true);
        const unknownCommand = await client.executeCommand(
          '/liri-unknown-command'
        );
        expect(unknownCommand.executed).toBe(false);
        if (
          snapshot.commands.some((command) => command.name === 'permission')
        ) {
          const permission = await client.executeCommand('/permission');
          expect(permission.executed).toBe(true);
          expect(permission.result?.kind).toBe('success');
          expect(String(permission.result?.text)).toContain('current preset');
        }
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
        if (expectSkill) {
          expect(
            snapshot.skills.some((skill) => skill.name === expectSkill)
          ).toBe(true);
          const loaded = await loadDshSkills(client);
          const skill = loaded.skills.find((item) => item.name === expectSkill);
          expect(skill !== undefined).toBe(true);
          expect(skill!.content.length).toBeGreaterThan(20);
          expect(loaded.warnings).toEqual([]);
        }
        if (expectMcpTool) {
          const mcpTool = snapshot.tools.find((tool) =>
            tool.name.includes(expectMcpTool)
          );
          expect(mcpTool !== undefined).toBe(true);
          const result = await client.callTool(mcpTool!.name, {
            message: 'hello',
          });
          expect(result.isError).toBe(false);
          expect(JSON.stringify(result.content)).toContain('mcp:hello');
        }
        if (expectDeniedTool) {
          const denied = await client.callTool(expectDeniedTool, {
            message: 'hello',
          });
          expect(denied.isError).toBe(true);
          expect(JSON.stringify(denied.content)).toContain(
            'denied by liri fixture guard'
          );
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
