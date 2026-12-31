/** 把 Liri 自定义 Provider 生成为 DSH `llm-pi-ai/provider` 覆盖层行与环境变量。 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { DshRuntimePaths } from './runtimePaths';

export interface LiriCustomProviderInput {
  id: string;
  name?: string;
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  models: readonly string[];
  api?: string;
}

export interface CustomProviderPatchProvider {
  routeKey: string;
  displayName: string;
  envName?: string;
  modelCount: number;
}

export interface CustomProviderPatchBuildResult {
  patchYaml: string;
  env: Record<string, string>;
  providers: CustomProviderPatchProvider[];
  skipped: Array<{ id: string; reason: string }>;
}

export interface LiriCatalogProviderRouteSpec {
  /** pi-ai 已安装 provider id（catalog route）。 */
  routeId: string;
  /** 是否把 Liri 配置的 baseURL 写入 catalog 行（azure/标准类型为 true）。 */
  includeBaseUrl: boolean;
}

/** Liri ProviderType → pi-ai catalog 路由规格（由启动器消费，单测保证与 env 映射一致）。 */
export const LIRI_CATALOG_PROVIDER_ROUTES: Readonly<
  Record<string, LiriCatalogProviderRouteSpec>
> = {
  openai: { routeId: 'openai', includeBaseUrl: true },
  deepseek: { routeId: 'deepseek', includeBaseUrl: true },
  anthropic: { routeId: 'anthropic', includeBaseUrl: true },
  google: { routeId: 'google', includeBaseUrl: true },
  moonshot: { routeId: 'moonshotai', includeBaseUrl: true },
  grok: { routeId: 'xai', includeBaseUrl: true },
  azure: { routeId: 'azure', includeBaseUrl: true },
  vertex: { routeId: 'google-vertex', includeBaseUrl: false },
  bedrock: { routeId: 'amazon-bedrock', includeBaseUrl: false },
};

export interface DshCatalogProviderInput {
  /** Liri provider 记录 id（仅用于错误/日志定位）。 */
  id: string;
  name?: string;
  /** pi-ai 已安装 provider id（如 azure、google-vertex、amazon-bedrock）。 */
  routeId: string;
  /** 凭据环境变量名；缺省时不写 apiKeyEnv，交给 pi-ai ambient discovery。 */
  envName?: string;
  baseUrl?: string;
  headers?: Record<string, string>;
}

export interface CatalogProviderPatchBuildResult {
  patchYaml: string;
  providers: Array<{
    routeId: string;
    displayName: string;
    envName?: string;
  }>;
  skipped: Array<{ id: string; reason: string }>;
}

function quote(value: string): string {
  return JSON.stringify(value);
}

function sanitizeRouteFragment(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function mapLiriCustomProviderApi(api: string | undefined): string {
  const normalized = api?.trim().toLowerCase();
  if (
    !normalized ||
    normalized === 'openai' ||
    normalized === 'openai-completions'
  ) {
    return 'openai-completions';
  }
  if (normalized === 'anthropic' || normalized === 'anthropic-messages') {
    return 'anthropic-messages';
  }
  if (normalized === 'openai-responses') return 'openai-responses';
  return api!.trim();
}

export function writeProviderPatchFile(
  paths: DshRuntimePaths,
  patchYaml: string
): string {
  const dir = join(paths.dataRoot, 'dsh-compat');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'liri-providers.patch.yml');
  writeFileSync(file, patchYaml, { encoding: 'utf8', mode: 0o600 });
  return file;
}

export function buildCatalogProviderPatch(
  inputs: readonly DshCatalogProviderInput[]
): CatalogProviderPatchBuildResult {
  const providers: CatalogProviderPatchBuildResult['providers'] = [];
  const skipped: Array<{ id: string; reason: string }> = [];
  const rows: string[] = [];
  const usedRouteIds = new Set<string>();

  for (const input of inputs) {
    const rawId = typeof input.id === 'string' ? input.id.trim() : '';
    const routeId =
      typeof input.routeId === 'string' ? input.routeId.trim() : '';
    if (!routeId) {
      skipped.push({ id: rawId, reason: 'missing routeId' });
      continue;
    }
    if (usedRouteIds.has(routeId)) {
      skipped.push({ id: rawId, reason: `duplicate route ${routeId}` });
      continue;
    }
    usedRouteIds.add(routeId);
    const displayName =
      (typeof input.name === 'string' && input.name.trim()) || routeId;
    const envName =
      typeof input.envName === 'string' && input.envName.trim()
        ? input.envName.trim()
        : undefined;
    const baseUrl =
      typeof input.baseUrl === 'string' && input.baseUrl.trim()
        ? input.baseUrl.trim()
        : undefined;
    const headers =
      input.headers && typeof input.headers === 'object'
        ? Object.entries(input.headers).filter(
            (entry): entry is [string, string] =>
              typeof entry[0] === 'string' && typeof entry[1] === 'string'
          )
        : [];

    const lines: string[] = [];
    lines.push(
      `    - id: ${quote(`llm-pi-ai-liri-${sanitizeRouteFragment(routeId) || 'provider'}`)}`
    );
    lines.push(`      name: "@deepseek-ai/dsh-llm-pi-ai/provider"`);
    lines.push(`      config:`);
    lines.push(`        provider: ${quote(routeId)}`);
    lines.push(`        displayName: ${quote(displayName)}`);
    if (envName) lines.push(`        apiKeyEnv: ${quote(envName)}`);
    if (baseUrl) lines.push(`        baseURL: ${quote(baseUrl)}`);
    if (headers.length > 0) {
      lines.push(`        headers:`);
      for (const [key, value] of headers) {
        lines.push(`          ${quote(key)}: ${quote(value)}`);
      }
    }
    rows.push(lines.join('\n'));
    providers.push({
      routeId,
      displayName,
      ...(envName ? { envName } : {}),
    });
  }

  return {
    patchYaml: rows.length > 0 ? `- insert:\n${rows.join('\n')}\n` : '',
    providers,
    skipped,
  };
}

export function combineProviderPatches(...patches: string[]): string {
  const nonEmpty = patches
    .map((patch) => patch.trim())
    .filter((patch) => patch.length > 0);
  if (nonEmpty.length === 0) return '';
  if (nonEmpty.length === 1) return `${nonEmpty[0]}\n`;
  const header = '- insert:\n';
  const rows = nonEmpty.map((patch) => {
    if (!patch.startsWith(header)) return patch;
    return patch.slice(header.length).trimEnd();
  });
  return `${header}${rows.join('\n')}\n`;
}

export function buildCustomProviderPatch(
  inputs: readonly LiriCustomProviderInput[]
): CustomProviderPatchBuildResult {
  const env: Record<string, string> = {};
  const providers: CustomProviderPatchProvider[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];
  const rows: string[] = [];
  const usedRouteKeys = new Set<string>();

  for (const input of inputs) {
    const rawId = typeof input.id === 'string' ? input.id.trim() : '';
    if (!rawId) {
      skipped.push({ id: '', reason: 'missing id' });
      continue;
    }
    const baseUrl =
      typeof input.baseUrl === 'string' ? input.baseUrl.trim() : '';
    if (!baseUrl) {
      skipped.push({ id: rawId, reason: 'missing baseUrl' });
      continue;
    }
    const models = Array.from(
      new Set(
        (Array.isArray(input.models) ? input.models : [])
          .filter((model): model is string => typeof model === 'string')
          .map((model) => model.trim())
          .filter((model) => model.length > 0)
      )
    );
    if (models.length === 0) {
      skipped.push({ id: rawId, reason: 'no enabled models' });
      continue;
    }

    const fragment = sanitizeRouteFragment(rawId) || 'provider';
    let routeKey = `liri-custom-${fragment}`;
    let suffix = 2;
    while (usedRouteKeys.has(routeKey)) {
      routeKey = `liri-custom-${fragment}-${suffix}`;
      suffix += 1;
    }
    usedRouteKeys.add(routeKey);

    const displayName =
      (typeof input.name === 'string' && input.name.trim()) || rawId;
    const modelIds = models.map((model) => model);
    const api = mapLiriCustomProviderApi(input.api);
    const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
    const envName = apiKey
      ? `LIRI_DSH_${routeKey.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
      : undefined;
    if (envName && apiKey) env[envName] = apiKey;

    const headers =
      input.headers && typeof input.headers === 'object'
        ? Object.entries(input.headers).filter(
            (entry): entry is [string, string] =>
              typeof entry[0] === 'string' && typeof entry[1] === 'string'
          )
        : [];

    const lines: string[] = [];
    lines.push(`    - id: ${quote(`llm-pi-ai-${routeKey}`)}`);
    lines.push(`      name: "@deepseek-ai/dsh-llm-pi-ai/provider"`);
    lines.push(`      config:`);
    lines.push(`        provider: ${quote(routeKey)}`);
    lines.push(`        displayName: ${quote(displayName)}`);
    lines.push(`        api: ${quote(api)}`);
    lines.push(`        baseURL: ${quote(baseUrl)}`);
    if (envName) lines.push(`        apiKeyEnv: ${quote(envName)}`);
    if (headers.length > 0) {
      lines.push(`        headers:`);
      for (const [key, value] of headers) {
        lines.push(`          ${quote(key)}: ${quote(value)}`);
      }
    }
    lines.push(`        models:`);
    for (const modelId of modelIds) {
      lines.push(`          - id: ${quote(modelId)}`);
    }
    rows.push(lines.join('\n'));
    providers.push({
      routeKey,
      displayName,
      ...(envName ? { envName } : {}),
      modelCount: modelIds.length,
    });
  }

  return {
    patchYaml: rows.length > 0 ? `- insert:\n${rows.join('\n')}\n` : '',
    env,
    providers,
    skipped,
  };
}
