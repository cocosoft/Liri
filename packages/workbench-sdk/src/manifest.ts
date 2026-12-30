/**
 * T8：Workbench Extension manifest 类型与 fail-closed 校验器（规格 §10.2）。
 *
 * R1 安全补强：manifestVersion/本地化 label/发布者命名空间 moduleId/闭合
 * capability-permission 词汇表/规范化字节签名辅助。
 */

export type WorkbenchUiMode = 'iframe' | 'webview' | 'declarative' | 'trusted';

export type LocalizedText =
  | string
  | {
      default: string;
      [locale: string]: string;
    };

export interface WorkbenchExtensionNav {
  label?: LocalizedText;
  description?: LocalizedText;
  /** 旧第一方兼容字段；第三方请使用本地化 label/description */
  labelKey?: string;
  descriptionKey?: string;
  icon?: string;
  order?: number;
}

export interface WorkbenchExtensionUi {
  mode: WorkbenchUiMode;
  entry?: string;
  apiVersion: number;
  /** declarative 模式可声明表单/卡片/表格页面描述 */
  schema?: Record<string, unknown>;
}

export interface WorkbenchExtensionManifest {
  manifestVersion: number;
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

export const WORKBENCH_MANIFEST_VERSION = 1;
export const WORKBENCH_UI_API_VERSION = 1;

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

/** 允许的扩展导航槽位（§10.2） */
export const ALLOWED_EXTENSION_GROUPS: readonly string[] = [
  'modules',
  'observability',
  'observability-widget',
  'connect',
  'connector',
  'personal',
  'extensions',
];

/** 闭合扩展能力词汇表（宿主安装/加载/敏感调用三处校验） */
export const WORKBENCH_EXTENSION_CAPABILITY_SET: readonly string[] = [
  'tools',
  'config',
  'events',
  'workbench.ui',
  'mcp.client',
  'network',
  'settings',
  'composer',
  'storage',
];

export function isValidExtensionPermission(permission: string): boolean {
  if (permission === 'settings') return true;
  if (
    permission === 'fs:workspace-read' ||
    permission === 'fs:workspace-write'
  ) {
    return true;
  }
  if (permission.startsWith('network:')) {
    const host = permission.slice('network:'.length);
    return /^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::\d{1,5})?$/iu.test(host);
  }
  return false;
}

export function isNamespacedModuleId(moduleId: string): boolean {
  return /^ext\.[a-z0-9][a-z0-9._-]*$/iu.test(moduleId);
}

/**
 * 规范化 manifest 字节：递归按键排序的稳定 JSON，供签名/摘要覆盖。
 */
export function canonicalizeWorkbenchManifest(value: unknown): string {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalize);
    if (input && typeof input === 'object') {
      const record = input as Record<string, unknown>;
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(record).sort()) {
        sorted[key] = normalize(record[key]);
      }
      return sorted;
    }
    return input;
  };
  return JSON.stringify(normalize(value));
}

/**
 * 签名用规范化字节：与 {@link canonicalizeWorkbenchManifest} 同规则，但剥离
 * `integrity.signature`（签名本身不能覆盖签名值，否则无法稳定计算）。
 */
export function canonicalizeWorkbenchManifestForSignature(
  value: unknown
): string {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const integrity = record.integrity;
    if (
      integrity &&
      typeof integrity === 'object' &&
      !Array.isArray(integrity)
    ) {
      const { signature: _signature, ...rest } = integrity as Record<
        string,
        unknown
      >;
      return canonicalizeWorkbenchManifest({ ...record, integrity: rest });
    }
  }
  return canonicalizeWorkbenchManifest(value);
}

export function resolveLocalizedText(
  value: LocalizedText | undefined,
  locale: string = 'default'
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value;
  return value[locale] ?? value.default;
}

const TOP_LEVEL_KEYS = new Set([
  'manifestVersion',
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
const NAV_KEYS = new Set([
  'label',
  'description',
  'labelKey',
  'descriptionKey',
  'icon',
  'order',
]);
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
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

function validateLocalizedText(
  value: unknown,
  path: string,
  errors: string[]
): void {
  if (typeof value === 'string') {
    if (!value.trim()) errors.push(`${path}: required non-empty string`);
    return;
  }
  if (!isRecord(value)) {
    errors.push(`${path}: must be a non-empty string or localized object`);
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (key !== 'default' && !/^[a-z]{2}(?:-[A-Za-z]{2})?$/u.test(key)) {
      errors.push(`${path}.${key}: invalid locale key`);
    }
    if (typeof entry !== 'string' || !entry.trim()) {
      errors.push(`${path}.${key}: must be a non-empty string`);
    }
  }
  if (typeof value.default !== 'string' || !value.default.trim()) {
    errors.push(`${path}.default: required non-empty string`);
  }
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

  if (raw.manifestVersion !== WORKBENCH_MANIFEST_VERSION) {
    errors.push(
      `manifestVersion: unsupported version: ${String(raw.manifestVersion)} (expected ${WORKBENCH_MANIFEST_VERSION})`
    );
  }

  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) errors.push('id: required non-empty string');
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) errors.push('name: required non-empty string');
  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  if (!/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(version)) {
    errors.push('version: must be semver (e.g. 1.0.0)');
  }
  const moduleId = typeof raw.moduleId === 'string' ? raw.moduleId.trim() : '';
  if (!moduleId) errors.push('moduleId: required non-empty string');
  else if (RESERVED_CORE_MODULE_IDS.includes(moduleId)) {
    errors.push(`moduleId: reserved core module: ${moduleId}`);
  } else if (!isNamespacedModuleId(moduleId)) {
    errors.push(
      `moduleId: must be publisher-namespaced (ext.<publisher>.<name>): ${moduleId}`
    );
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
      if (nav.label === undefined && nav.labelKey === undefined) {
        errors.push('workbench.nav.label: required localized label');
      }
      if (nav.label !== undefined) {
        validateLocalizedText(nav.label, 'workbench.nav.label', errors);
      }
      if (nav.description !== undefined) {
        validateLocalizedText(
          nav.description,
          'workbench.nav.description',
          errors
        );
      }
      if (nav.labelKey !== undefined) {
        if (typeof nav.labelKey !== 'string' || !nav.labelKey.trim()) {
          errors.push('workbench.nav.labelKey: must be non-empty string');
        }
      }
      if (nav.descriptionKey !== undefined) {
        if (
          typeof nav.descriptionKey !== 'string' ||
          !nav.descriptionKey.trim()
        ) {
          errors.push('workbench.nav.descriptionKey: must be non-empty string');
        }
      }
      if (
        nav.order !== undefined &&
        (typeof nav.order !== 'number' || !Number.isFinite(nav.order))
      ) {
        errors.push('workbench.nav.order: must be finite number');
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
      if (
        typeof ui.apiVersion !== 'number' ||
        !Number.isInteger(ui.apiVersion) ||
        ui.apiVersion < 1
      ) {
        errors.push('workbench.ui.apiVersion: required positive integer');
      } else if (ui.apiVersion !== WORKBENCH_UI_API_VERSION) {
        errors.push(
          `workbench.ui.apiVersion: unsupported version: ${ui.apiVersion} (expected ${WORKBENCH_UI_API_VERSION})`
        );
      }
      if (mode === 'iframe' || mode === 'webview') {
        const entry = typeof ui.entry === 'string' ? ui.entry.trim() : '';
        if (!entry)
          errors.push('workbench.ui.entry: required for iframe/webview');
        else if (!validEntryUrl(entry)) {
          errors.push(`workbench.ui.entry: invalid URL: ${entry}`);
        }
      }
      if (mode === 'declarative') {
        const hasSchema = isRecord(ui.schema);
        const entry = typeof ui.entry === 'string' && ui.entry.trim();
        if (!hasSchema && !entry) {
          errors.push(
            'workbench.ui: declarative mode requires entry or schema'
          );
        }
      }
      if (mode === 'trusted') {
        const integrity = isRecord(raw.integrity) ? raw.integrity : undefined;
        if (!integrity?.signature || !integrity?.publisher) {
          errors.push(
            'workbench.ui.mode=trusted requires integrity.signature and integrity.publisher'
          );
        }
      }
    }
  }

  const capabilities = raw.capabilities;
  if (capabilities !== undefined) {
    if (!isStringArray(capabilities)) {
      errors.push('capabilities: must be string[]');
    } else {
      for (const capability of capabilities) {
        if (!WORKBENCH_EXTENSION_CAPABILITY_SET.includes(capability)) {
          errors.push(`capabilities: unknown capability: ${capability}`);
        }
      }
    }
  }

  const permissions = raw.permissions;
  if (permissions !== undefined) {
    if (!isStringArray(permissions)) {
      errors.push('permissions: must be string[]');
    } else {
      for (const permission of permissions) {
        if (!isValidExtensionPermission(permission)) {
          errors.push(
            `permissions: unknown or malformed permission: ${permission}`
          );
        }
      }
    }
  }

  if (raw.skills !== undefined && !isStringArray(raw.skills)) {
    errors.push('skills: must be string[]');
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
  return {
    ok: true,
    manifest: raw as unknown as WorkbenchExtensionManifest,
    errors: [],
  };
}
