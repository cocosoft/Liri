/**
 * A6-1-2c：doc 生命周期服务（@openliri/office/doc/DocLifecycleService）单测
 *
 * 端口全部 mock：不触碰 MCP 全局单例、不写审计文件、不起真实定时器（仅验证状态机与调用时序）。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DocLifecycleService } from '@openliri/office/doc/DocLifecycleService';
import {
  DocModuleStatus,
  type OfficeCLIVersionConstraint,
} from '@openliri/office/doc/types';
import type {
  DocLifecyclePorts,
  DocOfficeCliDetectionPort,
  DocToolManagerPort,
  DocRuntimeToolMetaPort,
  OfficeCliMcpConfigPort,
  OfficeMcpPort,
  WorkflowEnginePort,
} from '@openliri/office/ports';
import { MCPServerStatus } from '@openliri/mcp/types';

// 默认输出目录指向独立的空目录，避免共享 preload 目录中的其他测试产物污染 documents 断言。
const isolatedOutputDir = fs.mkdtempSync(
  path.join(os.tmpdir(), 'doc-lifecycle-empty-')
);
afterAll(() => {
  fs.rmSync(isolatedOutputDir, { recursive: true, force: true });
});

interface McpStubOptions {
  hasServer?: boolean;
  addError?: Error | null;
  connectResult?: boolean;
  syncCount?: number;
  injectedTools?: number;
  connStatus?: string | undefined;
  aliveStatuses?: readonly string[];
  hasServerError?: Error | null;
}

interface McpStub {
  port: OfficeMcpPort;
  calls: string[];
  configs: unknown[];
  options: McpStubOptions;
}

function makeMcpStub(options: McpStubOptions = {}): McpStub {
  const state: McpStubOptions = {
    hasServer: false,
    addError: null,
    connectResult: false,
    syncCount: 0,
    injectedTools: 0,
    connStatus: undefined,
    aliveStatuses: [MCPServerStatus.CONNECTED, MCPServerStatus.CONNECTING],
    hasServerError: null,
    ...options,
  };
  const calls: string[] = [];
  const configs: unknown[] = [];
  const port: OfficeMcpPort = {
    async hasOfficeCliServer() {
      calls.push('hasOfficeCliServer');
      if (state.hasServerError) throw state.hasServerError;
      return Boolean(state.hasServer);
    },
    async addOfficeCliServer(config) {
      calls.push('addOfficeCliServer');
      configs.push(config);
      if (state.addError) throw state.addError;
    },
    async connectOfficeCliDirect(config) {
      calls.push('connectOfficeCliDirect');
      configs.push(config);
      return Boolean(state.connectResult);
    },
    async syncServerTools(config) {
      calls.push('syncServerTools');
      configs.push(config);
      return {
        count: state.syncCount ?? 0,
        injectedTools: state.injectedTools ?? 0,
      };
    },
    async getOfficeCliConnectionStatus() {
      calls.push('getOfficeCliConnectionStatus');
      return {
        connStatus: state.connStatus,
        aliveStatuses: state.aliveStatuses ?? [],
      };
    },
  };
  return { port, calls, configs, options: state };
}

interface Harness {
  service: DocLifecycleService;
  flags: Record<string, boolean>;
  detection: DocOfficeCliDetectionPort & {
    detectCalls: number;
    constraint: { knownIncompatible: string[] };
  };
  mcp: McpStub;
  tools: {
    registered: string[];
    unregistered: string[];
    metas: Array<{ name: string; meta: DocRuntimeToolMetaPort }>;
    disposed: number;
  };
  engine: { providers: string[] };
  audits: Array<{
    user: string;
    operation: string;
    target: string;
    result: string;
  }>;
  installPromptCalls: number;
  ports: DocLifecyclePorts;
}

function makeHarness(
  overrides: {
    flags?: Record<string, boolean>;
    mcp?: McpStubOptions;
    detection?: Partial<{
      installed: boolean;
      version?: string;
      path?: string;
      incompatible?: boolean;
      constraint: { knownIncompatible: string[] };
    }>;
    resolveOutputDir?: () => string;
  } = {}
): Harness {
  const flags: Record<string, boolean> = {
    DOC_MODULE: true,
    DOC_TEMPLATE: false,
    ...(overrides.flags ?? {}),
  };

  const constraint = overrides.detection?.constraint ?? {
    knownIncompatible: [] as string[],
  };
  const info = {
    installed: overrides.detection?.installed ?? true,
    version: overrides.detection?.version,
    path: overrides.detection?.path,
    incompatible: overrides.detection?.incompatible,
  };
  const detection: Harness['detection'] = {
    detectCalls: 0,
    constraint,
    async detectOfficeCLI() {
      detection.detectCalls += 1;
      return info;
    },
    getVersionConstraint: (): OfficeCLIVersionConstraint => ({
      minVersion: '1.0.0',
      maxVersion: '1.x.x',
      knownIncompatible: constraint.knownIncompatible,
      lastTested: '1.0.144',
    }),
    resolveNativeBinary: () => '/bin/officecli',
    buildOfficeCLIMcpConfig: (cli) => ({
      type: 'stdio',
      name: 'officecli',
      command: cli.path || '/bin/officecli',
      args: ['mcp'],
      env: {},
    }),
  };

  const mcp = makeMcpStub(overrides.mcp);
  const tools: Harness['tools'] = {
    registered: [],
    unregistered: [],
    metas: [],
    disposed: 0,
  };
  const toolsPort: DocToolManagerPort = {
    registerTool: (tool) => {
      tools.registered.push(tool.name);
    },
    unregisterTool: (name) => {
      tools.unregistered.push(name);
    },
    executeTool: async () => ({ status: 'success' }),
    registerToolMeta: (name, meta) => {
      tools.metas.push({ name, meta });
      return () => {
        tools.disposed += 1;
      };
    },
  };

  const engine: Harness['engine'] = { providers: [] };
  const workflowEngine: WorkflowEnginePort = {
    hasProvider: (id) => engine.providers.includes(id),
    registerProvider: (provider) => {
      engine.providers.push(provider.providerId);
    },
    execute: async () => ({ stopReason: 'completed', completedSteps: [] }),
  };

  const audits: Harness['audits'] = [];
  const harness: Harness = {
    service: null as unknown as DocLifecycleService,
    flags,
    detection,
    mcp,
    tools,
    engine,
    audits,
    installPromptCalls: 0,
    ports: {
      featureFlag: { isEnabled: (flag) => flags[flag] ?? false },
      tools: toolsPort,
      pipeline: {
        getToolRegistry: () => ({ getTool: () => null }),
        getCoreAPI: () => ({
          getChatManager: () => ({
            persistDocWorkflowProgress: async () => {},
          }),
        }),
        getWorkflowEngine: () => workflowEngine,
        createRunRecordCollector: () => ({
          observer: {},
          record: {},
          drain: async () => {},
        }),
      },
      mcp: mcp.port,
      governance: [
        {
          name: 'office:workflow',
          category: 'doc',
          pack: 'office',
          riskClass: 'external',
          readOnly: false,
        },
        {
          name: 'office:doc-pipeline',
          category: 'doc',
          pack: 'office',
          riskClass: 'write',
          readOnly: false,
        },
        {
          name: 'office:edit',
          category: 'doc',
          pack: 'office',
          riskClass: 'write',
          readOnly: false,
        },
      ],
      resolveOutputDir: overrides.resolveOutputDir ?? (() => isolatedOutputDir),
      detection,
      audit: {
        record: async (entry) => {
          audits.push(entry);
        },
      },
      registerInstallPrompt: () => {
        harness.installPromptCalls += 1;
      },
    },
  };
  harness.service = new DocLifecycleService(harness.ports);
  return harness;
}

describe('A6-1-2c DocLifecycleService', () => {
  it('DOC_MODULE feature flag 关闭：onReady 直接返回，不检测/不注册', async () => {
    const h = makeHarness({ flags: { DOC_MODULE: false } });

    await h.service.onReady();

    expect(h.detection.detectCalls).toBe(0);
    expect(h.mcp.calls).toEqual([]);
    expect(h.tools.registered).toEqual([]);
    expect(h.service.getStatus()).toBe(DocModuleStatus.UNINITIALIZED);
    expect(h.service.getCapabilities().status).toBe(
      DocModuleStatus.UNINITIALIZED
    );
  });

  it('onReady 幂等/单飞：并发与重复调用只检测一次、工具只注册一次', async () => {
    const h = makeHarness({
      mcp: { syncCount: 7, injectedTools: 7 },
      detection: {
        installed: true,
        version: '1.0.144',
        path: '/bin/officecli',
      },
    });

    await Promise.all([h.service.onReady(), h.service.onReady()]);
    await h.service.onReady();

    expect(h.detection.detectCalls).toBe(1);
    expect(h.tools.registered).toEqual([
      'office:workflow',
      'office:doc-pipeline',
      'office:edit',
    ]);
    expect(h.audits.map((a) => a.operation)).toEqual(['doc_init_full']);
    expect(h.service.getStatus()).toBe(DocModuleStatus.FULL);
    await h.service.onDestroy();
  });

  it('onReady 在开关关闭时不缓存未就绪状态：后续开启开关仍可初始化', async () => {
    const h = makeHarness({ flags: { DOC_MODULE: false } });
    await h.service.onReady();
    expect(h.service.getStatus()).toBe(DocModuleStatus.UNINITIALIZED);

    h.flags['DOC_MODULE'] = true;
    await h.service.onReady();
    expect(h.detection.detectCalls).toBe(1);
    expect(h.service.getStatus()).toBe(DocModuleStatus.FULL);
    await h.service.onDestroy();
  });

  it('完整模式：检测到兼容 OfficeCLI ⇒ 注册 MCP / 同步工具 / 注册编排工具与 Provider / 可销毁', async () => {
    const h = makeHarness({
      mcp: { syncCount: 7, injectedTools: 7 },
      detection: {
        installed: true,
        version: '1.0.144',
        path: '/bin/officecli',
      },
    });

    await h.service.onReady();

    expect(h.service.getStatus()).toBe(DocModuleStatus.FULL);
    expect(h.mcp.calls).toEqual(['addOfficeCliServer', 'syncServerTools']);
    const config = h.mcp.configs[0] as OfficeCliMcpConfigPort;
    expect(config.command).toBe('/bin/officecli');
    expect(h.tools.registered).toEqual([
      'office:workflow',
      'office:doc-pipeline',
      'office:edit',
    ]);
    expect(h.tools.metas.map((m) => m.name)).toEqual([
      'office:workflow',
      'office:doc-pipeline',
      'office:edit',
    ]);
    expect(h.tools.metas[0]?.meta).toEqual({
      category: 'doc',
      pack: 'office',
      riskClass: 'external',
      readOnly: false,
      destructive: undefined,
    });
    expect(h.engine.providers).toEqual(['doc-orchestrator', 'doc']);
    expect(h.audits.map((a) => a.operation)).toEqual(['doc_init_full']);

    const caps = h.service.getCapabilities();
    expect(caps.status).toBe(DocModuleStatus.FULL);
    expect(caps.officeCliInfo).toEqual({
      installed: true,
      version: '1.0.144',
    });
    expect(caps.connectedCount).toBe(1);
    expect(caps.toolCount).toBe(7);
    expect(caps.documents).toEqual([]);

    await h.service.onDestroy();
    expect(h.service.getStatus()).toBe(DocModuleStatus.SHUTDOWN);
    expect(h.tools.unregistered).toEqual([
      'office:workflow',
      'office:doc-pipeline',
      'office:edit',
    ]);
    expect(h.tools.disposed).toBe(3);
  });

  it('OfficeCLI 版本不兼容 ⇒ 降级模式（安装引导 + 审计，不注册 MCP，提前返回）', async () => {
    const h = makeHarness({
      detection: {
        installed: true,
        version: '0.9.0',
        constraint: { knownIncompatible: ['0.9.0'] },
      },
    });

    await h.service.onReady();

    expect(h.service.getStatus()).toBe(DocModuleStatus.DEGRADED);
    expect(h.mcp.calls).toEqual([]);
    expect(h.installPromptCalls).toBe(1);
    expect(h.audits.map((a) => a.operation)).toEqual(['doc_init_degraded']);
    // 版本不兼容分支提前 return（不注册编排工具/不启动健康检查）
    expect(h.tools.registered).toEqual([]);
  });

  it('detect 返回 incompatible=true（不在 knownIncompatible 黑名单）也必须降级', async () => {
    const h = makeHarness({
      detection: {
        installed: true,
        version: '2.0.0',
        incompatible: true,
      },
    });

    await h.service.onReady();

    expect(h.service.getStatus()).toBe(DocModuleStatus.DEGRADED);
    expect(h.mcp.calls).toEqual([]);
    expect(h.audits.map((a) => a.operation)).toEqual(['doc_init_degraded']);
    expect(h.tools.registered).toEqual([]);
  });

  it('检测未安装但 MCP 已有 officecli ⇒ FULL 并同步工具', async () => {
    const h = makeHarness({
      detection: { installed: false },
      mcp: { hasServer: true, syncCount: 3, injectedTools: 3 },
    });

    await h.service.onReady();

    expect(h.service.getStatus()).toBe(DocModuleStatus.FULL);
    expect(h.mcp.calls).toEqual(['hasOfficeCliServer', 'syncServerTools']);
    expect(h.service.getCapabilities().toolCount).toBe(3);
    expect(h.service.getCapabilities().officeCliInfo).toEqual({
      installed: true,
      version: undefined,
    });
    await h.service.onDestroy();
  });

  it('检测未安装且无已有 MCP：直连成功 ⇒ FULL + 同步；失败 ⇒ DEGRADED', async () => {
    const ok = makeHarness({
      detection: { installed: false },
      mcp: { hasServer: false, connectResult: true, syncCount: 5 },
    });
    await ok.service.onReady();
    expect(ok.service.getStatus()).toBe(DocModuleStatus.FULL);
    expect(ok.mcp.calls).toEqual([
      'hasOfficeCliServer',
      'connectOfficeCliDirect',
      'syncServerTools',
    ]);
    expect(ok.service.getCapabilities().toolCount).toBe(5);
    await ok.service.onDestroy();

    const fail = makeHarness({
      detection: { installed: false },
      mcp: { hasServer: false, connectResult: false },
    });
    await fail.service.onReady();
    expect(fail.service.getStatus()).toBe(DocModuleStatus.DEGRADED);
    expect(fail.mcp.calls).toEqual([
      'hasOfficeCliServer',
      'connectOfficeCliDirect',
    ]);
    expect(fail.installPromptCalls).toBe(1);
    expect(fail.audits.map((a) => a.operation)).toEqual(['doc_init_degraded']);
    await fail.service.onDestroy();
  });

  it('MCP 服务器注册失败 ⇒ 降级（不抛错、不写成功审计）', async () => {
    const h = makeHarness({
      detection: { installed: true, version: '1.0.144' },
      mcp: { addError: new Error('boom') },
    });

    await h.service.onReady();

    expect(h.service.getStatus()).toBe(DocModuleStatus.DEGRADED);
    expect(h.mcp.calls).toEqual(['addOfficeCliServer']);
    expect(h.audits.map((a) => a.operation)).toEqual(['doc_init_degraded']);
    await h.service.onDestroy();
  });

  it('refreshMCPStatus：FULL 直接返回；非 FULL 检出 MCP 服务器 ⇒ 修正 FULL 并同步；异常被隔离', async () => {
    const full = makeHarness({ mcp: { hasServer: true, syncCount: 4 } });
    await full.service.onReady();
    full.mcp.calls.length = 0;
    await full.service.refreshMCPStatus();
    expect(full.mcp.calls).toEqual([]);
    await full.service.onDestroy();

    const idle = makeHarness({ mcp: { hasServer: true, syncCount: 2 } });
    await idle.service.refreshMCPStatus();
    expect(idle.service.getStatus()).toBe(DocModuleStatus.FULL);
    expect(idle.mcp.calls).toEqual(['hasOfficeCliServer', 'syncServerTools']);
    expect(idle.service.getCapabilities().toolCount).toBe(2);

    const broken = makeHarness({
      mcp: { hasServerError: new Error('mcp down') },
    });
    await expect(broken.service.refreshMCPStatus()).resolves.toBeUndefined();
    expect(broken.service.getStatus()).toBe(DocModuleStatus.UNINITIALIZED);
  });

  it('健康检查 tick：连接失效触发重连并恢复 FULL；连接存活则跳过', async () => {
    const h = makeHarness({
      mcp: {
        syncCount: 7,
        injectedTools: 7,
        connStatus: MCPServerStatus.ERROR,
      },
    });
    await h.service.onReady();
    h.mcp.calls.length = 0;
    h.mcp.options.connStatus = MCPServerStatus.ERROR;
    h.mcp.options.connectResult = true;
    h.mcp.options.syncCount = 9;

    await h.service.runHealthCheckTick();

    expect(h.mcp.calls).toEqual([
      'getOfficeCliConnectionStatus',
      'connectOfficeCliDirect',
      'syncServerTools',
    ]);
    expect(h.service.getStatus()).toBe(DocModuleStatus.FULL);
    expect(h.service.getCapabilities().toolCount).toBe(9);
    expect(h.audits.map((a) => a.operation)).toContain('doc_reconnect');

    h.mcp.calls.length = 0;
    h.mcp.options.connStatus = MCPServerStatus.CONNECTED;
    await h.service.runHealthCheckTick();
    expect(h.mcp.calls).toEqual(['getOfficeCliConnectionStatus']);
    await h.service.onDestroy();
  });

  it('handleOfficeCLICrash：重连失败 3 次后降级并审计', async () => {
    const h = makeHarness({ mcp: { connectResult: false } });

    await h.service.handleOfficeCLICrash();

    expect(h.mcp.calls).toEqual([
      'connectOfficeCliDirect',
      'connectOfficeCliDirect',
      'connectOfficeCliDirect',
    ]);
    expect(h.service.getStatus()).toBe(DocModuleStatus.DEGRADED);
    expect(h.audits.map((a) => a.operation)).toEqual(['doc_degraded']);
  });

  it('getCapabilities 扫描输出目录（支持各类文件并返回绝对路径，跳过隐藏文件）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-lifecycle-'));
    try {
      fs.writeFileSync(path.join(dir, 'a.docx'), 'a');
      fs.writeFileSync(path.join(dir, 'b.txt'), 'b');
      fs.writeFileSync(path.join(dir, '.hidden'), 'h');
      const h = makeHarness({ resolveOutputDir: () => dir });

      const caps = h.service.getCapabilities();
      expect(caps.documents.map((d) => d.name).sort()).toEqual([
        'a.docx',
        'b.txt',
      ]);
      expect(caps.documents.every((d) => d.size === 1 && !!d.path)).toBe(true);
      expect(caps.documents.find((d) => d.name === 'b.txt')?.path).toBe(
        path.join(dir, 'b.txt')
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('createWorkflowTool / createPipelineTool 保持既有工具元信息', () => {
    const h = makeHarness();
    const workflow = h.service.createWorkflowTool();
    expect(workflow.name).toBe('office:workflow');
    expect(workflow.aliases).toContain('office_workflow');
    const pipeline = h.service.createPipelineTool();
    expect(pipeline.name).toBe('office:doc-pipeline');
  });
});
