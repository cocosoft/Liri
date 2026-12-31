/**
 * Minimal stdio MCP server fixture (no external deps) used to verify
 * config-only DSH bundles that mount @deepseek-ai/dsh-mcp-client rows.
 */
import { createInterface } from 'node:readline';

const TOOLS = [
  {
    name: 'fixture_echo',
    description: 'Echo the provided message with an mcp prefix.',
    inputSchema: {
      type: 'object',
      properties: { message: { type: 'string', description: 'Message' } },
      required: ['message'],
    },
  },
];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function handle(message) {
  if (message.id === undefined) return;
  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'liri-fixture-mcp', version: '1.0.0' },
      },
    });
    return;
  }
  if (message.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: message.id, result: { tools: TOOLS } });
    return;
  }
  if (message.method === 'tools/call') {
    const toolName = message.params?.name;
    const args = message.params?.arguments ?? {};
    if (toolName === 'fixture_echo') {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          content: [{ type: 'text', text: `mcp:${String(args.message ?? '')}` }],
        },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32601, message: `unknown tool: ${String(toolName)}` },
    });
    return;
  }
  if (message.method === 'ping') {
    send({ jsonrpc: '2.0', id: message.id, result: {} });
    return;
  }
  if (message.method === 'resources/list') {
    send({ jsonrpc: '2.0', id: message.id, result: { resources: [] } });
    return;
  }
  if (message.method === 'prompts/list') {
    send({ jsonrpc: '2.0', id: message.id, result: { prompts: [] } });
    return;
  }
  send({
    jsonrpc: '2.0',
    id: message.id,
    error: {
      code: -32601,
      message: `method not found: ${String(message.method)}`,
    },
  });
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  handle(message);
});
