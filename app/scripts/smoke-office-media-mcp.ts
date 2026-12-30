#!/usr/bin/env bun
/**
 * 独立 MCP Client 冒烟：office-mcp + media-mcp（image/video/audio）。
 *
 * 用法（app 目录）：bun run scripts/smoke-office-media-mcp.ts
 */
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const APP_DIR = resolve(import.meta.dir, '..');
const REPO_ROOT = resolve(APP_DIR, '..');

interface SmokeResult {
  server: string;
  tools: string[];
  resources: string[];
  prompts: string[];
}

async function smoke(
  serverName: string,
  scriptRel: string,
  env: Record<string, string>
): Promise<SmokeResult> {
  const script = resolve(REPO_ROOT, scriptRel);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['run', script],
    cwd: REPO_ROOT,
    env: { ...process.env, ...env } as Record<string, string>,
  });
  const client = new Client({ name: 'liri-mcp-smoke', version: '1.0.0' });
  await client.connect(transport);
  try {
    const tools = await client.listTools();
    const resources = await client.listResources();
    const prompts = await client.listPrompts();
    if (tools.tools.length === 0) {
      throw new Error(`${serverName}: tools/list 返回空`);
    }
    return {
      server: serverName,
      tools: tools.tools.map((t) => t.name),
      resources: resources.resources.map((r) => r.uri),
      prompts: prompts.prompts.map((p) => p.name),
    };
  } finally {
    await client.close();
  }
}

const results = [
  await smoke('office-mcp', 'packages/office-mcp/src/server.ts', {
    OFFICE_MCP_WORKSPACE_ROOT: APP_DIR,
  }),
  await smoke('media-mcp:image', 'packages/media-mcp/src/server.ts', {
    MEDIA_MCP_DOMAIN: 'image',
    MEDIA_MCP_WORKSPACE_ROOT: APP_DIR,
  }),
  await smoke('media-mcp:video', 'packages/media-mcp/src/server.ts', {
    MEDIA_MCP_DOMAIN: 'video',
    MEDIA_MCP_WORKSPACE_ROOT: APP_DIR,
  }),
  await smoke('media-mcp:audio', 'packages/media-mcp/src/server.ts', {
    MEDIA_MCP_DOMAIN: 'audio',
    MEDIA_MCP_WORKSPACE_ROOT: APP_DIR,
  }),
];

process.stdout.write(`${JSON.stringify({ ok: true, results }, null, 2)}\n`);
