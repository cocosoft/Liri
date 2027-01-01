/**
 * #2907：distill_repro — 将失败会话转成最小可复现用例（离线可运行）。
 *
 * 只读会话事件，生成：
 * - 最小失败事件窗口 fixture.json（从失败前最后一条用户消息到首个异常事件）；
 * - 独立断言脚本 repro_assert.ts（校验依赖哈希 + 断言失败签名复现）；
 * - 依赖文件 sha256/size/mtime 快照；
 * 产物写入受管 temp 目录，不修改生产测试或工作区文件。
 */
import {
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { resolveTempDir } from '@openliri/infra/environment';
import { Tool } from '@openliri/infra/utils/toolContract/Tool';
import { createToolResult } from '@openliri/infra/utils/toolContract/ToolResult';
import type { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';

export interface DistillReproEvent {
  type: string;
  seq: number;
  time?: number;
  data?: Record<string, unknown>;
}

export interface DistillDependencyHash {
  path: string;
  sha256: string;
  size: number;
  mtimeMs: number;
}

export interface DistillReproFixture {
  schemaVersion: 1;
  sessionId: string;
  range: { fromSeq: number; toSeq: number };
  failure: { seq: number; type: string; kind: string; toolName?: string };
  events: DistillReproEvent[];
  dependencyHashes: DistillDependencyHash[];
}

export interface DistillReproResult {
  ok: boolean;
  reason?: string;
  fixture?: DistillReproFixture;
  assertScript?: string;
}

export interface DistillReproDeps {
  loadEvents?: (sessionId: string) => Promise<DistillReproEvent[]>;
  /** 测试注入：禁止真实写盘时使用 */
  artifactsRoot?: string;
}

const MAX_EVENTS = 200;
const MAX_DEPS = 10;
const MAX_OUTPUT_BYTES = 512 * 1024;
const SECRET_RE = /\b(sk-[A-Za-z0-9_-]{8,}|bearer\s+[A-Za-z0-9._-]{8,})\b/gi;

function redact(value: unknown): string {
  return String(value ?? '').replace(SECRET_RE, '[REDACTED]');
}

function sanitizeEvent(event: DistillReproEvent): DistillReproEvent {
  const clone = JSON.parse(JSON.stringify(event)) as DistillReproEvent;
  const data = clone.data;
  if (data && typeof data === 'object') {
    for (const key of ['content', 'result', 'error', 'message', 'text']) {
      if (typeof data[key] === 'string') {
        data[key] = redact(data[key]).slice(0, 2000);
      }
    }
  }
  return clone;
}

function findFirstFailure(
  events: readonly DistillReproEvent[]
): { event: DistillReproEvent; kind: string; toolName?: string } | null {
  for (const event of events) {
    const data = event.data ?? {};
    if (event.type === 'tool/result' && data.isError === true) {
      return {
        event,
        kind: 'tool-error',
        ...(typeof data.toolName === 'string'
          ? { toolName: data.toolName }
          : {}),
      };
    }
    if (
      event.type === 'turn/end' &&
      (data.finishReason === 'error' || data.finishReason === 'canceled')
    ) {
      return { event, kind: 'turn-error' };
    }
  }
  return null;
}

function collectFilePaths(events: readonly DistillReproEvent[]): string[] {
  const paths = new Set<string>();
  for (const event of events) {
    if (
      event.type !== 'assistant/tool_call' &&
      event.type !== 'tool/call' &&
      event.type !== 'assistant/tool_use'
    ) {
      continue;
    }
    const data = event.data ?? {};
    const input = (data.args ?? data.input ?? data) as Record<string, unknown>;
    for (const key of ['file_path', 'path', 'relativePath']) {
      const value = input?.[key];
      if (typeof value === 'string' && value.trim()) {
        paths.add(value.trim());
        if (paths.size >= MAX_DEPS) break;
      }
    }
    if (paths.size >= MAX_DEPS) break;
  }
  return [...paths];
}

function hashDependency(path: string): DistillDependencyHash | null {
  try {
    if (!existsSync(path)) return null;
    const st = statSync(path);
    if (!st.isFile()) return null;
    const sha256 = createHash('sha256')
      .update(readFileSync(path))
      .digest('hex');
    return { path, sha256, size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    // @ignore-catch — 不可读/不存在的依赖跳过，不阻断生成复现
    return null;
  }
}

export function distillRepro(options: {
  sessionId: string;
  events: readonly DistillReproEvent[];
  fromSeq?: number;
  toSeq?: number;
}): DistillReproResult {
  const fromSeq = options.fromSeq;
  const toSeq = options.toSeq;
  const filtered = options.events.filter(
    (e) =>
      (fromSeq === undefined || e.seq >= fromSeq) &&
      (toSeq === undefined || e.seq <= toSeq)
  );
  if (filtered.length === 0) {
    return { ok: false, reason: 'no_events_in_range' };
  }
  const failure = findFirstFailure(filtered);
  if (!failure) {
    return { ok: false, reason: 'no_failure_event' };
  }
  const failureIndex = filtered.findIndex((e) => e.seq === failure.event.seq);
  let startIndex = 0;
  for (let i = failureIndex; i >= 0; i--) {
    if (filtered[i]?.type === 'user/message') {
      startIndex = i;
      // 若前一条是 turn/start 则一并纳入最小窗口
      if (i > 0 && filtered[i - 1]?.type === 'turn/start') startIndex = i - 1;
      break;
    }
  }
  let window = filtered.slice(startIndex, failureIndex + 1).map(sanitizeEvent);
  if (window.length > MAX_EVENTS) {
    window = window.slice(window.length - MAX_EVENTS);
  }
  const dependencies = collectFilePaths(window)
    .map(hashDependency)
    .filter((x): x is DistillDependencyHash => x !== null);
  const fixture: DistillReproFixture = {
    schemaVersion: 1,
    sessionId: options.sessionId,
    range: {
      fromSeq: window[0]?.seq ?? failure.event.seq,
      toSeq: window[window.length - 1]?.seq ?? failure.event.seq,
    },
    failure: {
      seq: failure.event.seq,
      type: failure.event.type,
      kind: failure.kind,
      ...(failure.toolName ? { toolName: failure.toolName } : {}),
    },
    events: window,
    dependencyHashes: dependencies,
  };
  const serialized = JSON.stringify(fixture, null, 2);
  if (Buffer.byteLength(serialized, 'utf-8') > MAX_OUTPUT_BYTES) {
    return { ok: false, reason: 'fixture_size_exceeded' };
  }
  const assertScript = `import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(join(dir, 'fixture.json'), 'utf-8'));

// 1) 依赖哈希快照校验（文件变更 ⇒ 明确报错，不静默通过）
for (const dep of fixture.dependencyHashes ?? []) {
  const hash = createHash('sha256').update(readFileSync(dep.path)).digest('hex');
  if (hash !== dep.sha256) {
    throw new Error('依赖文件已变更（hash mismatch）: ' + dep.path);
  }
  const size = statSync(dep.path).size;
  if (size !== dep.size) {
    throw new Error('依赖文件大小已变更（size mismatch）: ' + dep.path);
  }
}

// 2) 断言最小窗口内仍存在声明的失败事件
const failure = fixture.failure;
const matches = (fixture.events ?? []).some((e) =>
  e.seq === failure.seq &&
  e.type === failure.type &&
  (failure.kind !== 'tool-error' || e.data?.isError === true)
);
if (!matches) {
  throw new Error('未复现目标失败事件: ' + JSON.stringify(failure));
}
console.log('REPRODUCED ' + JSON.stringify(failure));
`;
  return { ok: true, fixture, assertScript };
}

const OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'string',
  description:
    'JSON：{ ok, reason?, dir?, fixturePath?, assertScriptPath?, failure?, eventCount, dependencyCount }',
};

export const DistillReproTool = {
  create(deps: DistillReproDeps = {}): Tool {
    return {
      name: 'distill_repro',
      description:
        '把失败会话转成最小可复现用例：提取失败前最后一条用户消息到首个异常事件的最小窗口，生成离线断言脚本与依赖文件哈希快照，产物写入受管 temp 目录（不修改生产测试）。',
      outputJsonSchema: OUTPUT_SCHEMA,
      params: [
        {
          name: 'sessionId',
          type: 'string',
          description: '目标会话 ID（缺省使用当前会话）',
          required: false,
        },
        {
          name: 'fromSeq',
          type: 'number',
          description: '可选：事件范围起点 seq',
          required: false,
        },
        {
          name: 'toSeq',
          type: 'number',
          description: '可选：事件范围终点 seq',
          required: false,
        },
      ],
      aliases: ['repro', 'minimal_repro'],
      searchHint: 'distill repro minimal reproduce failure session test',
      isEnabled: () => true,
      riskClass: 'read' as const,
      isReadOnly: () => true,
      isDestructive: () => false,
      isConcurrencySafe: () => true,
      execute: async (
        input: Record<string, unknown>,
        context: ToolUseContext
      ) => {
        const sessionId =
          (typeof input.sessionId === 'string' && input.sessionId.trim()) ||
          (context as { sessionId?: string })?.sessionId ||
          '';
        if (!sessionId) {
          return createToolResult(
            JSON.stringify({ ok: false, reason: 'sessionId_required' }),
            { metadata: { ok: false, reason: 'sessionId_required' } }
          );
        }
        if (!deps.loadEvents) {
          return createToolResult(
            JSON.stringify({ ok: false, reason: 'event_loader_unavailable' }),
            { metadata: { ok: false, reason: 'event_loader_unavailable' } }
          );
        }
        try {
          const events = await deps.loadEvents(sessionId);
          const result = distillRepro({
            sessionId,
            events,
            ...(typeof input.fromSeq === 'number'
              ? { fromSeq: input.fromSeq }
              : {}),
            ...(typeof input.toSeq === 'number' ? { toSeq: input.toSeq } : {}),
          });
          if (!result.ok || !result.fixture || !result.assertScript) {
            const reason = result.reason ?? 'unknown';
            return createToolResult(
              JSON.stringify({ ok: false, reason, sessionId }),
              { metadata: { ok: false, reason } }
            );
          }
          const safeId = sessionId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
          const root =
            deps.artifactsRoot ??
            join(resolveTempDir(), 'distill-repro', `${safeId}-${Date.now()}`);
          mkdirSync(root, { recursive: true });
          const fixturePath = join(root, 'fixture.json');
          const scriptPath = join(root, 'repro_assert.ts');
          writeFileSync(
            fixturePath,
            JSON.stringify(result.fixture, null, 2),
            'utf-8'
          );
          writeFileSync(scriptPath, result.assertScript, 'utf-8');
          const summary = {
            ok: true,
            dir: root,
            fixturePath,
            assertScriptPath: scriptPath,
            failure: result.fixture.failure,
            eventCount: result.fixture.events.length,
            dependencyCount: result.fixture.dependencyHashes.length,
          };
          return createToolResult(JSON.stringify(summary), {
            metadata: summary,
          });
        } catch (error) {
          // @ignore-catch — 失败转为 ok:false ToolResult 结构化返回
          const reason = error instanceof Error ? error.message : String(error);
          return createToolResult(
            JSON.stringify({ ok: false, reason, sessionId }),
            { metadata: { ok: false, reason } }
          );
        }
      },
      getInfo: function () {
        return {
          name: this.name,
          description: this.description,
          params: this.params,
          outputJsonSchema: OUTPUT_SCHEMA,
          aliases: this.aliases,
          enabled: this.isEnabled(),
          readOnly: this.isReadOnly(),
          destructive: this.isDestructive?.() || false,
          concurrencySafe: this.isConcurrencySafe(),
          deferred: false,
          alwaysLoad: true,
          interruptBehavior: 'block' as const,
        };
      },
    };
  },
};
