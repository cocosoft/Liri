/**
 * 工具可见性报表端点运行期采集回归（issue #734）
 *
 * 断言：
 *  - 空注册表 ⇒ 仍显式输出 runtimeLoaded=false（不能因 size=0 省略）；
 *  - 单工具 getInfo() 抛错 ⇒ 不影响后续工具已加载集合与描述采集。
 */
import { describe, expect, it } from 'bun:test';
import { SessionAgentOps } from '../../src/runtime/api/sessionAgentOps';
import { createToolVisibilityOpsFacade } from '../../src/entrypoints/coreApiAppDepsFacades';

type StubTool = {
  name: string;
  getInfo: () => { name?: string; description?: string };
};

function makeOps(tools: StubTool[]): SessionAgentOps {
  return new SessionAgentOps({
    getToolManager: () => ({ getAllTools: () => tools }) as never,
    getToolVisibilityOps: createToolVisibilityOpsFacade(),
  } as never);
}

describe('getToolVisibilityReport 运行期采集（#734）', () => {
  it('空注册表 ⇒ runtimeLoaded 显式为 false', async () => {
    const report = await makeOps([]).getToolVisibilityReport({
      taskType: 'chat',
    });
    const bash = report.find((r) => r.name === 'bash');
    expect(bash).toBeDefined();
    expect(bash!.runtimeLoaded).toBe(false);
  });

  it('单工具 getInfo 抛错不中断其余工具采集', async () => {
    const tools: StubTool[] = [
      {
        name: 'file_read',
        getInfo() {
          throw new Error('boom');
        },
      },
      {
        name: 'bash',
        getInfo: () => ({ name: 'bash', description: 'run' }),
      },
    ];
    const report = await makeOps(tools).getToolVisibilityReport({
      taskType: 'chat',
    });
    const bash = report.find((r) => r.name === 'bash');
    expect(bash?.runtimeLoaded).toBe(true);
    expect(bash?.description).toBe('run');
    expect(report.find((r) => r.name === 'file_read')?.runtimeLoaded).toBe(
      true
    );
    expect(report.find((r) => r.name === 'mcp_tool')?.runtimeLoaded).toBe(
      false
    );
  });
});
