/**
 * OpenLiri DSH bridge Host plugin.
 *
 * Runs inside the embedded DSH runtime and exposes read/call endpoints over a
 * token-authenticated loopback HTTP server:
 *   GET  /status        -> liveness
 *   GET  /snapshot      -> DSH tools + skills summaries
 *   POST /tools/call    -> execute one DSH tool via ctx.tools.execute
 *   POST /skills/get    -> load one skill definition body
 *
 * Environment:
 *   LIRI_DSH_BRIDGE_TOKEN      required shared secret (header x-liri-bridge-token)
 *   LIRI_DSH_BRIDGE_INFO_FILE  optional file path where `{ url, pid }` is written
 *   LIRI_DSH_BRIDGE_HOST       optional bind host (default 127.0.0.1)
 */
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const name = 'liri-dsh-bridge';
export const inject = ['tools', 'skills', 'commands', 'systemPrompt', 'agents'];

const MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_CALL_TIMEOUT_MS = 60000;
const MAX_CALL_TIMEOUT_MS = 180000;

function writeJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        reject(new Error(`invalid JSON body: ${error.message}`));
      }
    });
    req.on('error', reject);
  });
}

function serializeTools(ctx) {
  const defs =
    typeof ctx.tools?.getAll === 'function' ? ctx.tools.getAll() : [];
  return defs.map((def) => ({
    name: def.name,
    description: typeof def.description === 'string' ? def.description : '',
    parameters:
      def.parameters && typeof def.parameters === 'object'
        ? def.parameters
        : { type: 'object', properties: {} },
  }));
}

function serializeCommands(ctx, warnings) {
  try {
    if (typeof ctx.commands?.list !== 'function') return [];
    const listed = ctx.commands.list(undefined);
    return (Array.isArray(listed) ? listed : []).map((command) => ({
      name: command.name,
      ...(typeof command.description === 'string'
        ? { description: command.description }
        : {}),
      ...(command.input && typeof command.input === 'object'
        ? { input: command.input }
        : {}),
    }));
  } catch (error) {
    warnings.push(`commands: ${error.message}`);
    return [];
  }
}

function summarizeSkills(list) {
  return list.map((skill) => ({
    name: skill.name,
    description: typeof skill.description === 'string' ? skill.description : '',
    ...(typeof skill.path === 'string' ? { path: skill.path } : {}),
    ...(typeof skill.whenToUse === 'string'
      ? { whenToUse: skill.whenToUse }
      : {}),
    ...(skill.invocation ? { invocation: skill.invocation } : {}),
    ...(typeof skill.source === 'string' ? { source: skill.source } : {}),
    ...(typeof skill.provider === 'string' ? { provider: skill.provider } : {}),
  }));
}

export function apply(ctx) {
  const token = process.env.LIRI_DSH_BRIDGE_TOKEN ?? '';
  const infoFile = process.env.LIRI_DSH_BRIDGE_INFO_FILE ?? '';
  const host = process.env.LIRI_DSH_BRIDGE_HOST ?? '127.0.0.1';
  if (!token) {
    process.stdout.write(
      '[liri-dsh-bridge] LIRI_DSH_BRIDGE_TOKEN missing; bridge disabled\n'
    );
    return;
  }

  const authorized = (req) =>
    typeof req.headers['x-liri-bridge-token'] === 'string' &&
    req.headers['x-liri-bridge-token'] === token;

  const server = createServer(async (req, res) => {
    try {
      if (!authorized(req)) {
        writeJson(res, 401, { error: 'unauthorized' });
        return;
      }
      const url = new URL(req.url ?? '/', `http://${host}`);
      if (req.method === 'GET' && url.pathname === '/status') {
        writeJson(res, 200, {
          ok: true,
          name: '@openliri/dsh-bridge',
          pid: process.pid,
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/snapshot') {
        const warnings = [];
        let skills = [];
        try {
          if (typeof ctx.skills?.list === 'function') {
            const list = await ctx.skills.list({ cwd: process.cwd() });
            skills = summarizeSkills(list);
          }
        } catch (error) {
          warnings.push(`skills: ${error.message}`);
        }
        writeJson(res, 200, {
          tools: serializeTools(ctx),
          skills,
          commands: serializeCommands(ctx, warnings),
          cwd: process.cwd(),
          warnings,
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/prompt') {
        const warnings = [];
        let sections = [];
        let contexts = [];
        try {
          if (typeof ctx.systemPrompt?.assemble === 'function') {
            const assembly = await ctx.systemPrompt.assemble({});
            sections = (Array.isArray(assembly.sections)
              ? assembly.sections
              : []
            ).map((section) => ({
              name: section.name,
              order: section.order,
              text: typeof section.text === 'string' ? section.text : '',
              ...(section.complete === true ? { complete: true } : {}),
            }));
            contexts = (Array.isArray(assembly.contexts)
              ? assembly.contexts
              : []
            ).map((context) => ({
              name: context.name,
              text: typeof context.text === 'string' ? context.text : '',
            }));
          }
        } catch (error) {
          warnings.push(`systemPrompt: ${error.message}`);
        }
        writeJson(res, 200, { sections, contexts, warnings });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/tools/call') {
        const body = await readJsonBody(req);
        const toolName = typeof body.name === 'string' ? body.name : '';
        if (!toolName) {
          writeJson(res, 400, { error: 'name is required' });
          return;
        }
        const requestedTimeout = Number(body.timeoutMs);
        const timeoutMs =
          Number.isFinite(requestedTimeout) && requestedTimeout > 0
            ? Math.min(requestedTimeout, MAX_CALL_TIMEOUT_MS)
            : DEFAULT_CALL_TIMEOUT_MS;
        const args =
          body.arguments && typeof body.arguments === 'object'
            ? body.arguments
            : {};
        const result = await ctx.tools.execute({
          calls: [
            {
              type: 'tool-call',
              id: randomUUID(),
              name: toolName,
              arguments: JSON.stringify(args),
            },
          ],
          signal: AbortSignal.timeout(timeoutMs),
        });
        const call = Array.isArray(result.results) ? result.results[0] : null;
        const outcome = call?.result;
        if (!outcome) {
          writeJson(res, 502, { error: 'tool produced no result' });
          return;
        }
        writeJson(res, 200, {
          isError: outcome.isError === true,
          content: Array.isArray(outcome.content) ? outcome.content : [],
          ...(outcome.value !== undefined ? { value: outcome.value } : {}),
          ...(outcome.error ? { error: outcome.error } : {}),
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/commands/execute') {
        const body = await readJsonBody(req);
        const line = typeof body.line === 'string' ? body.line.trim() : '';
        if (!line) {
          writeJson(res, 400, { error: 'line is required' });
          return;
        }
        if (
          typeof ctx.agents?.create !== 'function' ||
          typeof ctx.commands?.execute !== 'function'
        ) {
          writeJson(res, 501, { error: 'commands execution unavailable' });
          return;
        }
        const cwd =
          typeof body.cwd === 'string' && body.cwd.trim()
            ? body.cwd.trim()
            : process.cwd();
        const controller = new AbortController();
        const timer = setTimeout(() => {
          controller.abort(new Error('command execution timed out'));
        }, 30000);
        let handle;
        try {
          handle = await ctx.agents.create({ meta: { cwd } });
          const execution = await ctx.commands.execute(
            handle.agent,
            line,
            [],
            controller.signal
          );
          if (!execution) {
            writeJson(res, 200, { executed: false });
            return;
          }
          writeJson(res, 200, {
            executed: true,
            commandId: execution.commandId,
            result: execution.result,
          });
        } finally {
          clearTimeout(timer);
          if (handle) {
            try {
              await handle.dispose();
            } catch {
              // ignore ephemeral agent cleanup failures
            }
          }
        }
        return;
      }
      if (req.method === 'POST' && url.pathname === '/skills/get') {
        const body = await readJsonBody(req);
        const skillName = typeof body.name === 'string' ? body.name : '';
        if (!skillName) {
          writeJson(res, 400, { error: 'name is required' });
          return;
        }
        if (typeof ctx.skills?.get !== 'function') {
          writeJson(res, 200, { skill: null });
          return;
        }
        const skill = await ctx.skills.get(skillName, {
          cwd: process.cwd(),
        });
        writeJson(res, 200, { skill: skill ?? null });
        return;
      }
      writeJson(res, 404, { error: 'not found' });
    } catch (error) {
      writeJson(res, 500, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  ctx.effect(() => {
    server.listen(0, host, () => {
      const address = server.address();
      const port =
        address && typeof address === 'object' ? address.port : 0;
      process.stdout.write(
        `liri-dsh-bridge: listening http://${host}:${port}\n`
      );
      if (infoFile) {
        try {
          mkdirSync(dirname(infoFile), { recursive: true });
          const tmp = `${infoFile}.tmp`;
          writeFileSync(
            tmp,
            `${JSON.stringify({ url: `http://${host}:${port}`, pid: process.pid })}\n`,
            'utf8'
          );
          renameSync(tmp, infoFile);
        } catch (error) {
          process.stderr.write(
            `[liri-dsh-bridge] failed to write info file: ${error instanceof Error ? error.message : String(error)}\n`
          );
        }
      }
    });
    return () => {
      try {
        server.closeAllConnections?.();
      } catch {
        // ignore
      }
      server.close();
      if (infoFile) {
        try {
          rmSync(infoFile, { force: true });
        } catch {
          // ignore
        }
      }
    };
  }, 'liri-dsh-bridge.server');
}

