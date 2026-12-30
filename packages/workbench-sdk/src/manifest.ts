/**
 * T8：Workbench Extension manifest 类型与 fail-closed 校验器（规格 §10.2）。
 */

export type WorkbenchUiMode = 'iframe' | 'webview' | 'declarative' | 'trusted';

export interface WorkbenchExtensionNav {
  labelKey: string;
  icon?: string;
  order?: number;
  descriptionKey?: string;
}

export interface WorkbenchExtensionUi {
  mode: WorkbenchUiMode;
  entry?: string;
  apiVersion: number;
  /** declarative 模式可声明表单/卡片/表格页面描述 */
  schema?: Record<string, unknown>;
}

export interface WorkbenchExtensionManifest {
  id: string;
  name: string;
  version: string;
  moduleId: string;
  workbench: {
    group: string;
    nav: WorkbenchExtensionNav;
    ui: WorkbenchExtensionUi;
  };
  mcp?: { servers?: string[] };
  skills?: string[];
  capabilities?: string[];
  permissions?: string[];
  settingsSchema?: Record<string, unknown>;
  integrity?: { signature?: string; publisher?: string };
}

export interface ManifestValidationResult {
  ok: boolean;
  manifest?: WorkbenchExtensionManifest;
  errors: string[];
}

/** 核心控制面/宿主页禁止第三方扩展覆盖（与 navRegistry.CORE_LOCKED_NAV_IDS 同源语义） */
export const RESERVED_CORE_MODULE_IDS: readonly string[] = [
  'core',
  'tools',
  'models',
  'skills',
  'mcp',
  'plugins',
  'permissions',
  'apikeys',
  'oauth',
  'terminal',
  'sandbox',
  'security',
  'agent',
  'projects',
  'files',
  'doc',
  'mail',
  'calendar',
];

export const ALLOWED_EXTENSION_GROUPS: readonly string[] = [
  'modules',
  'observability',
  'connect',
  'personal',
  'extensions',
];

const TOP_LEVEL_KEYS = new Set([
  'id',
  'name',
  'version',
  'moduleId',
  'workbench',
  'mcp',
  'skills',
  'capabilities',
  'permissions',
  'settingsSchema',
  'integrity',
]);

const WORKBENCH_KEYS = new Set(['group', 'nav', 'ui']);
const NAV_KEYS = new Set(['labelKey', 'icon', 'order', 'descriptionKey']);
const UI_KEYS = new Set(['mode', 'entry', 'apiVersion', 'schema']);
const UI_MODES: readonly WorkbenchUiMode[] = [
  'iframe',
  'webview',
  'declarative',
  'trusted',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function checkUnknownKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
  errors: string[]
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) errors.push(`${path}.${key}: unknown field`);
  }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function validEntryUrl(entry: string): boolean {
  if (entry.startsWith('/') && !entry.startsWith('//')) return true;
  try {
    const parsed = new URL(entry);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function validateWorkbenchExtensionManifest(
  raw: unknown
): ManifestValidationResult {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return { ok: false, errors: ['manifest: must be an object'] };
  }
  checkUnknownKeys(raw, TOP_LEVEL_KEYS, 'manifest', errors);

  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) errors.push('id: required non-empty string');
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) errors.push('name: required non-empty string');
  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  if (!/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(version)) {
    errors.push('version: must be semver (e.g. 1.0.0)');
  }
  const moduleId =
    typeof raw.moduleId === 'string' ? raw.moduleId.trim() : '';
  if (!moduleId) errors.push('moduleId: required non-empty string');
  if (RESERVED_CORE_MODULE_IDS.includes(moduleId)) {
    errors.push(`moduleId: reserved core module: ${moduleId}`);
  }

  const workbench = raw.workbench;
  if (!isRecord(workbench)) {
    errors.push('workbench: required object');
  } else {
    checkUnknownKeys(workbench, WORKBENCH_KEYS, 'workbench', errors);
    const group = typeof workbench.group === 'string' ? workbench.group : '';
    if (!ALLOWED_EXTENSION_GROUPS.includes(group)) {
      errors.push(`workbench.group: not extensible: ${group || '<empty>'}`);
    }
    const nav = workbench.nav;
    if (!isRecord(nav)) {
      errors.push('workbench.nav: required object');
    } else {
      checkUnknownKeys(nav, NAV_KEYS, 'workbench.nav', errors);
      if (typeof nav.labelKey !== 'string' || !nav.labelKey.trim()) {
        errors.push('workbench.nav.labelKey: required non-empty string');
      }
    }
    const ui = workbench.ui;
    if (!isRecord(ui)) {
      errors.push('workbench.ui: required object');
    } else {
      checkUnknownKeys(ui, UI_KEYS, 'workbench.ui', errors);
      const mode = ui.mode as WorkbenchUiMode;
      if (!UI_MODES.includes(mode)) {
        errors.push(`workbench.ui.mode: invalid mode: ${String(ui.mode)}`);
      }
      if (typeof ui.apiVersion !== 'number' || !Number.isInteger(ui.apiVersion) || ui.apiVersion < 1) {
        errors.push('workbench.ui.apiVersion: required positive integer');
      }
      if (mode === 'iframe' || mode === 'webview') {
        const entry = typeof ui.entry === 'string' ? ui.entry.trim() : '';
        if (!entry) errors.push('workbench.ui.entry: required for iframe/webview');
        else if (!validEntryUrl(entry)) {
          errors.push(`workbench.ui.entry: invalid URL: ${entry}`);
        }
      }
      if (mode === 'declarative') {
        const hasSchema = isRecord(ui.schema);
        const entry = typeof ui.entry === 'string' && ui.entry.trim();
        if (!hasSchema && !entry) {
          errors.push('workbench.ui: declarative mode requires entry or schema');
        }
      }
      if (mode === 'trusted') {
        const integrity = isRecord(raw.integrity) ? raw.integrity : undefined;
        if (!integrity?.signature || !integrity?.publisher) {
          errors.push('workbench.ui.mode=trusted requires integrity.signature and integrity.publisher');
        }
      }
    }
  }

  for (const field of ['skills', 'capabilities', 'permissions'] as const) {
    const value = raw[field];
    if (value !== undefined && !isStringArray(value)) {
      errors.push(`${field}: must be string[]`);
    }
  }

  const mcp = raw.mcp;
  if (mcp !== undefined) {
    if (!isRecord(mcp)) errors.push('mcp: must be an object');
    else if (mcp.servers !== undefined && !isStringArray(mcp.servers)) {
      errors.push('mcp.servers: must be string[]');
    }
  }
  if (raw.settingsSchema !== undefined && !isRecord(raw.settingsSchema)) {
    errors.push('settingsSchema: must be an object');
  }
  if (raw.integrity !== undefined) {
    if (!isRecord(raw.integrity)) errors.push('integrity: must be an object');
    else {
      if (
        raw.integrity.signature !== undefined &&
        typeof raw.integrity.signature !== 'string'
      ) {
        errors.push('integrity.signature: must be string');
      }
      if (
        raw.integrity.publisher !== undefined &&
        typeof raw.integrity.publisher !== 'string'
      ) {
        errors.push('integrity.publisher: must be string');
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, manifest: raw as unknown as WorkbenchExtensionManifest, errors: [] };
}
