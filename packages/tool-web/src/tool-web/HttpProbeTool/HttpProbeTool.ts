/**
 * HttpProbe 工具（P0，2026-12-07）
 *
 * 为什么需要它：`web_fetch` 的 SSRF 防护会拦截回环地址，
 * 而 `curl` 在 bash 安全门中不在允许列表 ⇒ 模型无法自测本机后端/开发服务。
 *
 * 安全边界（本工具就是边界，**不**复用 web_fetch 的 SSRF 判定）：
 * - 默认只允许回环主机；
 * - 需要探测其它开发主机时，显式设置 `LIRI_HTTP_PROBE_ALLOWLIST`
 *   （逗号分隔，`host` 或 `host:port`；设置后**替换**默认值，便于收紧）；
 * - 只允许 `GET` / `HEAD` / `POST`；不执行 shell、不写文件；
 * - 重定向逐跳校验，最多 2 跳；目标不在 allowlist ⇒ 拒绝；
 * - 响应体截断，避免把大响应塞进上下文。
 */

import { z } from 'zod';
import { BaseTool } from '@openliri/tool-base';
import {
  ToolTag,
  type ToolRiskClass,
} from '@openliri/infra/utils/toolContract/Tool';
import type {
  ToolResult,
  ToolUseContext,
  ToolParam,
  ToolCallProgress,
  ToolValidationResult,
  ToolFailureKind,
} from '@openliri/infra/utils/toolContract';
import {
  createToolResult,
  ErrorLevel,
  TOOL_FAILURE_KIND_ABORTED,
  ToolExecutionStatus,
  warnErrorLevelDeprecated,
} from '@openliri/infra/utils/toolContract/ToolResult';

// §7-D5（2026-12-12）：`errorLevel` 已废弃（失败归因唯一事实源 = failureKind）；观察期后迁移
warnErrorLevelDeprecated('tool-web/HttpProbeTool');
import {
  describeOutboundFailure,
  outboundFetch,
} from '@openliri/infra/utils/outboundFetch';
import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';
import { LOCAL_LOOPBACK_HOSTS } from '../WebFetchTool/preapproved';

export const HTTP_PROBE_ALLOWLIST_ENV = 'LIRI_HTTP_PROBE_ALLOWLIST';
const DEFAULT_ALLOWED_HOSTS = LOCAL_LOOPBACK_HOSTS;
const DEFAULT_MAX_BODY_CHARS = 20000;
const MAX_BODY_CHARS = 200000;
const HTTP_PROBE_MAX_REDIRECTS = 2;
const HTTP_PROBE_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface HttpProbeAllowEntry {
  host: string;
  /** 缺省 = 任意端口 */
  port?: number;
}

export interface HttpProbeTargetCheck {
  allowed: boolean;
  reason?: string;
}

/** 主机名归一：小写、去 IPv6 方括号 */
function normalizeHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
}

/** 解析单条 allowlist 项（`host` / `host:port` / 带方括号的 IPv6） */
function parseAllowEntry(raw: string): HttpProbeAllowEntry | null {
  const value = raw.trim();
  if (!value) return null;
  if (value === '*') return null; // 不支持通配：本工具刻意保持窄口

  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end <= 0) return null;
    const host = normalizeHost(value.slice(1, end));
    const rest = value.slice(end + 1);
    if (!rest) return { host };
    if (!/^:\d+$/.test(rest)) return null;
    return { host, port: Number(rest.slice(1)) };
  }

  const lastColon = value.lastIndexOf(':');
  if (lastColon > 0 && /^\d+$/.test(value.slice(lastColon + 1))) {
    return {
      host: normalizeHost(value.slice(0, lastColon)),
      port: Number(value.slice(lastColon + 1)),
    };
  }
  return { host: normalizeHost(value) };
}

/**
 * 解析 allowlist（纯函数）。
 *
 * 环境变量缺省 / 空白 ⇒ 默认回环；显式设置 ⇒ 以配置为准（可收紧到单个端口）。
 */
export function parseHttpProbeAllowlist(
  raw: string | undefined = process.env[HTTP_PROBE_ALLOWLIST_ENV]
): HttpProbeAllowEntry[] {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return DEFAULT_ALLOWED_HOSTS.map((host) => ({ host }));
  }
  return trimmed
    .split(',')
    .map(parseAllowEntry)
    .filter((entry): entry is HttpProbeAllowEntry => entry !== null);
}

/** 端口：显式端口优先；缺省按协议取 80/443 */
function resolvePort(parsed: URL): number {
  if (parsed.port) return Number(parsed.port);
  return parsed.protocol === 'https:' ? 443 : 80;
}

/** 目标是否在 allowlist 内（纯函数） */
export function isHttpProbeTargetAllowed(
  target: string,
  allowlist: readonly HttpProbeAllowEntry[] = parseHttpProbeAllowlist()
): HttpProbeTargetCheck {
  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    return { allowed: false, reason: 'URL 格式无效' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      allowed: false,
      reason: `仅允许 http/https，当前为 ${parsed.protocol}`,
    };
  }
  if (parsed.username || parsed.password) {
    return { allowed: false, reason: 'URL 不得包含用户名/密码' };
  }
  const host = normalizeHost(parsed.hostname);
  const port = resolvePort(parsed);
  const hit = allowlist.some(
    (entry) =>
      entry.host === host && (entry.port === undefined || entry.port === port)
  );
  if (!hit) {
    return {
      allowed: false,
      reason:
        `目标 ${host}:${port} 不在 http_probe allowlist 内；` +
        `默认只允许回环（${DEFAULT_ALLOWED_HOSTS.join(' / ')}）。` +
        `如需探测其它开发主机，请设置 ${HTTP_PROBE_ALLOWLIST_ENV}（格式 host:port）`,
    };
  }
  return { allowed: true };
}

const HttpProbeInputSchema = z.strictObject({
  url: z.string().url('URL格式无效').min(1, 'URL不能为空'),
  method: z.string().optional().default('GET'),
  headers: z.record(z.string()).optional().default({}),
  body: z.string().optional(),
  timeout: z.number().int().positive().max(30000).optional().default(10000),
  maxContentLength: z
    .number()
    .int()
    .positive()
    .max(MAX_BODY_CHARS)
    .optional()
    .default(DEFAULT_MAX_BODY_CHARS),
});

export interface HttpProbeResult {
  url: string;
  finalUrl: string;
  method: string;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
  bodyTruncated: boolean;
  durationMs: number;
}

function probeFailure(
  message: string,
  failureKind: ToolFailureKind,
  errorLevel: ErrorLevel = ErrorLevel.RECOVERABLE
): ToolResult<unknown> {
  return createToolResult(message, {
    status: ToolExecutionStatus.FAILURE,
    error: message,
    failureKind,
    errorLevel,
    newMessages: [{ role: 'system', content: `Error: ${message}` }],
  });
}

export class HttpProbeTool extends BaseTool {
  name = TOOL_NAME_CONSTANTS.http_probe;
  description =
    '探测本机/显式允许的开发 HTTP 服务（默认仅回环）。返回状态码、响应头与截断后的响应体；用于自测本地后端 API，替代被安全门拦截的 curl。';
  override outputJsonSchema = {
    type: 'object' as const,
    properties: {
      url: { type: 'string' },
      finalUrl: { type: 'string' },
      method: { type: 'string' },
      status: { type: 'number' },
      statusText: { type: 'string' },
      headers: { type: 'object' },
      body: { type: 'string' },
      bodyTruncated: { type: 'boolean' },
      durationMs: { type: 'number' },
    },
    required: [
      'url',
      'finalUrl',
      'method',
      'status',
      'statusText',
      'headers',
      'body',
      'bodyTruncated',
      'durationMs',
    ],
  };

  override tags = [ToolTag.NETWORK, ToolTag.READ];
  /** 避免把探测工具塞进默认披露面；模型经 tool_search 发现 */
  override shouldDefer = true;
  override searchHint = 'Probe a local dev HTTP endpoint without curl';

  params: ToolParam[] = [
    {
      name: 'url',
      type: 'string',
      description:
        '要探测的 URL（默认仅允许回环；其它开发主机需 LIRI_HTTP_PROBE_ALLOWLIST）',
      required: true,
      default: '',
    },
    {
      name: 'method',
      type: 'string',
      description: 'HTTP 方法：GET / HEAD / POST',
      required: false,
      default: 'GET',
    },
    {
      name: 'headers',
      type: 'object',
      description: '请求头（可选）',
      required: false,
      default: {},
    },
    {
      name: 'body',
      type: 'string',
      description: 'POST 请求体（可选，最大 100000 字符）',
      required: false,
      default: '',
    },
    {
      name: 'timeout',
      type: 'number',
      description: '超时时间（毫秒，最大 30000）',
      required: false,
      default: 10000,
    },
    {
      name: 'maxContentLength',
      type: 'number',
      description: '响应体最大字符数（默认 20000，最大 200000）',
      required: false,
      default: DEFAULT_MAX_BODY_CHARS,
    },
  ];

  override validateInput(input: any): ToolValidationResult {
    const result = HttpProbeInputSchema.safeParse(input);
    if (!result.success) {
      return {
        result: false,
        message: `HttpProbe输入验证失败: ${result.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; ')}`,
      };
    }
    const method = result.data.method.toUpperCase();
    if (!['GET', 'HEAD', 'POST'].includes(method)) {
      return {
        result: false,
        message: `method 必须是 GET / HEAD / POST，当前为 ${result.data.method}`,
      };
    }
    if (result.data.body !== undefined && method !== 'POST') {
      return {
        result: false,
        message: 'body 只能用于 POST；GET/HEAD 不接受请求体',
      };
    }
    if ((result.data.body?.length ?? 0) > 100_000) {
      return { result: false, message: 'body 超过 100000 字符上限' };
    }
    return { result: true };
  }

  override riskClassFor(input: Record<string, unknown>): ToolRiskClass {
    const method = String(input?.method ?? 'GET').toUpperCase();
    return method === 'POST' ? 'external' : 'read';
  }

  override isReadOnly(input?: Record<string, unknown>): boolean {
    const method = String(input?.method ?? 'GET').toUpperCase();
    return method !== 'POST';
  }

  async execute(
    input: Record<string, unknown>,
    context: ToolUseContext,
    onProgress?: ToolCallProgress<any>
  ): Promise<ToolResult<unknown>> {
    const startedAt = Date.now();
    const validated = HttpProbeInputSchema.safeParse(input);
    if (!validated.success) {
      return probeFailure(
        `参数校验失败: ${validated.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; ')}`,
        'tool_error'
      );
    }
    const params = validated.data;
    const method = params.method.toUpperCase();
    if (!['GET', 'HEAD', 'POST'].includes(method)) {
      return probeFailure(
        `method 必须是 GET / HEAD / POST，当前为 ${params.method}`,
        'tool_error'
      );
    }
    if (params.body !== undefined && method !== 'POST') {
      return probeFailure(
        'body 只能用于 POST；GET/HEAD 不接受请求体',
        'tool_error'
      );
    }
    if ((params.body?.length ?? 0) > 100_000) {
      return probeFailure('body 超过 100000 字符上限', 'tool_error');
    }

    let currentUrl = params.url;
    let currentMethod = method;
    let currentBody = params.body;
    let redirects = 0;

    try {
      for (;;) {
        const target = isHttpProbeTargetAllowed(currentUrl);
        if (!target.allowed) {
          return probeFailure(
            `安全检查失败: ${target.reason ?? '目标不在 allowlist 内'}`,
            'safety_blocked'
          );
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), params.timeout);
        const externalSignal = context.abortController?.signal;
        const forwardAbort = () => controller.abort();
        if (externalSignal) {
          if (externalSignal.aborted) forwardAbort();
          else
            externalSignal.addEventListener('abort', forwardAbort, {
              once: true,
            });
        }

        let response: Response;
        try {
          response = await outboundFetch(currentUrl, {
            method: currentMethod,
            headers: params.headers,
            ...(currentBody !== undefined ? { body: currentBody } : {}),
            redirect: 'manual',
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timer);
          externalSignal?.removeEventListener('abort', forwardAbort);
        }

        const location = response.headers.get('location');
        if (HTTP_PROBE_REDIRECT_STATUSES.has(response.status) && location) {
          if (redirects >= HTTP_PROBE_MAX_REDIRECTS) {
            return probeFailure(
              `重定向超过 ${HTTP_PROBE_MAX_REDIRECTS} 跳，已拒绝继续跟随`,
              'tool_error'
            );
          }
          const nextUrl = new URL(location, currentUrl).toString();
          const nextCheck = isHttpProbeTargetAllowed(nextUrl);
          if (!nextCheck.allowed) {
            return probeFailure(
              `重定向目标被拒绝: ${nextCheck.reason ?? nextUrl}`,
              'safety_blocked'
            );
          }
          if (response.status === 303) {
            currentMethod = 'GET';
            currentBody = undefined;
          }
          currentUrl = nextUrl;
          redirects += 1;
          continue;
        }

        const rawBody = currentMethod === 'HEAD' ? '' : await response.text();
        const truncated = rawBody.length > params.maxContentLength;
        const body = truncated
          ? rawBody.slice(0, params.maxContentLength)
          : rawBody;
        const headers: Record<string, string> = {};
        response.headers.forEach((value, key) => {
          headers[key] = value;
        });

        const result: HttpProbeResult = {
          url: params.url,
          finalUrl: currentUrl,
          method: currentMethod,
          status: response.status,
          statusText: response.statusText,
          headers,
          body,
          bodyTruncated: truncated,
          durationMs: Date.now() - startedAt,
        };
        onProgress?.({
          toolUseID: context.toolUseId || 'http-probe-tool',
          data: {
            type: 'http_probe',
            url: currentUrl,
            method: currentMethod,
            status: response.status,
            isRunning: false,
            isComplete: true,
          },
        });
        return createToolResult(result, {
          newMessages: [
            {
              role: 'system',
              content: `HTTP probe ${currentMethod} ${currentUrl} => ${response.status} (${Date.now() - startedAt}ms)`,
            },
          ],
        });
      }
    } catch (error) {
      const aborted = error instanceof Error && error.name === 'AbortError';
      if (aborted) {
        const canceled = context.abortController?.signal.aborted ?? false;
        return probeFailure(
          canceled
            ? 'Request canceled'
            : `Request timed out after ${params.timeout}ms`,
          canceled ? TOOL_FAILURE_KIND_ABORTED : 'env_unavailable',
          canceled ? ErrorLevel.RECOVERABLE : ErrorLevel.RETRYABLE
        );
      }
      const outboundHint = describeOutboundFailure(error);
      return probeFailure(
        outboundHint ??
          (error instanceof Error ? error.message : String(error)),
        outboundHint ? 'env_unavailable' : 'tool_error',
        ErrorLevel.RETRYABLE
      );
    }
  }
}

export function createHttpProbeTool(): HttpProbeTool {
  return new HttpProbeTool();
}
