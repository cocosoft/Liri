import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { mcpConnectionManager } from '@openliri/mcp/MCPConnectionManager';

import { tryLoadOfficeMcpTools } from '../../src/tools/packs/officeMcpBridge';
import { tryLoadMediaMcpTools } from '../../src/tools/packs/mediaMcpBridge';
import { tryLoadMailCalendarMcpTools } from '../../src/tools/packs/mailCalendarMcpBridge';
import { tryLoadBrowserMcpTools } from '../../src/tools/packs/browserMcpBridge';
import {
  createNotebookMcpProxyTools,
  NOTEBOOK_MCP_SERVER_NAME,
} from '../../src/tools/packs/notebookMcpBridge';
import {
  createEvalsMcpProxyTools,
  EVALS_MCP_SERVER_NAME,
} from '../../src/tools/packs/evalsMcpBridge';

const FIXTURE = resolve(import.meta.dir, 'fixtures/mcpToolFixtureServer.ts');

const ENV_KEYS = [
  'LIRI_OFFICE_MCP_COMMAND',
  'LIRI_OFFICE_MCP_ARGS',
  'LIRI_MEDIA_MCP_COMMAND',
  'LIRI_MEDIA_MCP_ARGS',
  'LIRI_MEDIA_IMAGE_MCP_COMMAND',
  'LIRI_MEDIA_IMAGE_MCP_ARGS',
  'LIRI_MAIL_CALENDAR_MCP_COMMAND',
  'LIRI_MAIL_CALENDAR_MCP_ARGS',
  'LIRI_BROWSER_MCP_COMMAND',
  'LIRI_BROWSER_MCP_ARGS',
  'LIRI_NOTEBOOK_MCP_COMMAND',
  'LIRI_NOTEBOOK_MCP_ARGS',
  'LIRI_EVALS_MCP_COMMAND',
  'LIRI_EVALS_MCP_ARGS',
] as const;
const previous = new Map<string, string | undefined>();
const tempDirs: string[] = [];
const serverNames: string[] = [];

function saveEnv(): void {
  for (const key of ENV_KEYS) {
    if (!previous.has(key)) previous.set(key, process.env[key]);
    delete process.env[key];
  }
}

function configureFixture(
  keyPrefix: string,
  toolNames: string,
  serverName: string
): void {
  process.env[`LIRI_${keyPrefix}_MCP_COMMAND`] = process.execPath;
  process.env[`LIRI_${keyPrefix}_MCP_ARGS`] = JSON.stringify([
    'run',
    FIXTURE,
    toolNames,
  ]);
  serverNames.push(serverName);
}

function tempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-mcp-e2e-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const name of serverNames.splice(0)) {
    try {
      await mcpConnectionManager.removeServer(name);
    } catch {
      // ignore cleanup error in test teardown
    }
  }
  for (const key of ENV_KEYS) {
    const value = previous.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  previous.clear();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const toolCtx = { abortController: new AbortController() } as never;

describe('workbench MCP real-server E2E (P0-2)', () => {
  it('office: real stdio MCP server -> canonical tool adapter', async () => {
    saveEnv();
    configureFixture('OFFICE', 'office_edit,doc_inspect', 'office-mcp');
    process.env['OFFICE_MCP_WORKSPACE_ROOT'] = tempWorkspace();
    const result = await tryLoadOfficeMcpTools();
    expect(result).not.toBeNull();
    const edit = result!.tools.find((tool) => tool.name === 'office:edit');
    expect(edit).toBeDefined();
    expect(edit!.aliases).toContain('office_edit');
    const res = (await edit!.execute({}, toolCtx)) as { success?: boolean };
    expect(res.success).not.toBe(false);
    const inspect = result!.tools.find((tool) => tool.name === 'doc_inspect');
    expect(inspect?.isReadOnly()).toBe(true);
    await result!.cleanup?.();
  });

  it('media: real stdio MCP server -> image domain tool', async () => {
    saveEnv();
    configureFixture('MEDIA', 'image_analysis', 'media-image-mcp');
    process.env['LIRI_MEDIA_IMAGE_MCP_COMMAND'] =
      process.env['LIRI_MEDIA_MCP_COMMAND'];
    delete process.env['LIRI_MEDIA_MCP_COMMAND'];
    process.env['LIRI_MEDIA_IMAGE_MCP_ARGS'] =
      process.env['LIRI_MEDIA_MCP_ARGS'];
    delete process.env['LIRI_MEDIA_MCP_ARGS'];
    const result = await tryLoadMediaMcpTools('image');
    expect(result).not.toBeNull();
    const tool = result!.tools.find((item) => item.name === 'image_analysis');
    expect(tool).toBeDefined();
    expect(tool!.isReadOnly()).toBe(true);
    const res = (await tool!.execute({}, toolCtx)) as { success?: boolean };
    expect(res.success).not.toBe(false);
    await result!.cleanup?.();
  });

  it('mail-calendar: real stdio MCP server -> canonical mail tool', async () => {
    saveEnv();
    configureFixture(
      'MAIL_CALENDAR',
      'mail_send,calendar_list',
      'mail-calendar-mcp'
    );
    const result = await tryLoadMailCalendarMcpTools();
    expect(result).not.toBeNull();
    const send = result!.tools.find((tool) => tool.name === 'mail:send');
    expect(send).toBeDefined();
    const res = (await send!.execute({}, toolCtx)) as { success?: boolean };
    expect(res.success).not.toBe(false);
    const list = result!.tools.find((tool) => tool.name === 'calendar:list');
    expect(list?.isReadOnly()).toBe(true);
    await result!.cleanup?.();
  });

  it('browser: real stdio MCP server -> browser tool', async () => {
    saveEnv();
    configureFixture('BROWSER', 'browser,browser_vision', 'browser-mcp');
    process.env['BROWSER_MCP_WORKSPACE_ROOT'] = tempWorkspace();
    const result = await tryLoadBrowserMcpTools();
    expect(result).not.toBeNull();
    const browser = result!.tools.find((tool) => tool.name === 'browser');
    expect(browser).toBeDefined();
    const res = (await browser!.execute({}, toolCtx)) as { success?: boolean };
    expect(res.success).not.toBe(false);
    expect(
      result!.tools.find((tool) => tool.name === 'browser_vision')?.isReadOnly()
    ).toBe(true);
    await result!.cleanup?.();
  });

  it('notebook: real stdio MCP server via lazy proxy tools', async () => {
    saveEnv();
    configureFixture(
      'NOTEBOOK',
      'notebook_read,notebook_validate',
      NOTEBOOK_MCP_SERVER_NAME
    );
    process.env['NOTEBOOK_MCP_WORKSPACE_ROOT'] = tempWorkspace();
    const tools = createNotebookMcpProxyTools();
    const read = tools.find((tool) => tool.name === 'notebook_read')!;
    expect(tools.map((tool) => tool.name)).toEqual([
      'notebook_read',
      'notebook_write_cell',
      'notebook_convert',
      'notebook_validate',
    ]);
    const res = (await read.execute({ path: 'demo.ipynb' }, toolCtx)) as {
      success?: boolean;
    };
    expect(res.success).not.toBe(false);
  });

  it('evals: real stdio MCP server via read-only lazy proxy tools', async () => {
    saveEnv();
    configureFixture(
      'EVALS',
      'eval_list_suites,eval_report',
      EVALS_MCP_SERVER_NAME
    );
    process.env['EVALS_MCP_WORKSPACE_ROOT'] = tempWorkspace();
    const tools = createEvalsMcpProxyTools();
    const list = tools.find((tool) => tool.name === 'eval_list_suites')!;
    const res = (await list.execute({}, toolCtx)) as { success?: boolean };
    expect(res.success).not.toBe(false);
    expect(
      tools.find((tool) => tool.name === 'eval_run_suite')?.isReadOnly()
    ).toBe(false);
  });
});
