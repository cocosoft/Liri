/**
 * #2664：WorkbenchExtension SDK —— manifest 类型、校验器与 HostBridge RPC 协议。
 *
 * 约束（规格 `.trae/specs/office-media-mcp-capability-packs-20261230.md` §10/T8）：
 * - 纯类型/纯函数，不接 client 路由、不加载 iframe、不安装/执行第三方代码；
 * - 独立包避免侵入 `packages/plugin-sdk`；
 * - 核心控制面页面由 CORE_LOCKED_NAV_IDS 锁定，第三方 manifest 不得覆盖；
 * - capabilities / permissions 采用闭合集合 fail-closed；未知危险字段（prototype 等）拒绝。
 */

export const WORKBENCH_EXTENSION_SCHEMA_VERSION = 1;
export const HOST_BRIDGE_PROTOCOL_VERSION = 1;

/** 核心控制面/宿主页导航 id（T7 CORE_LOCKED_NAV_IDS 的 SDK 副本，后续可由宿主注入覆盖） */
export const CORE_LOCKED_NAV_IDS: readonly string[] = [
  'models',
  'wb-models',
  'wb-mcp',
  'wb-plugins',
  'wb-permissions',
  'wb-apikeys',
  'wb-oauth',
  'wb-terminal',
  'wb-sandbox',
  'wb-security',
  'wb-dashboard',
  'wb-usage',
  'wb-logs',
  'wb-bg',
  'wb-agent',
  'wb-council',
  'wb-agent-advanced',
  'wb-skills',
  'projects',
  'wb-files',
];

export const WORKBENCH_UI_MODES = [
  'iframe',
  'webview',
  'declarative',
  'trusted',
] as const;
export type WorkbenchUiMode = (typeof WORKBENCH_UI_MODES)[number];

export const WORKBENCH_EXTENSION_CAPABILITIES = [
  'tools',
  'workbench.ui',
  'mcp.client',
  'skills',
  'config',
  'events',
  'network',
  'composer',
  'storage',
] as const;
export type WorkbenchExtensionCapability =
  (typeof WORKBENCH_EXTENSION_CAPABILITIES)[number];

export const WORKBENCH_EXTENSION_PERMISSION_PREFIXES = [
  'network:',
  'fs:',
  'mcp:',
  'config:',
] as const;

/** 权限闭集：network:<host> / fs:read|write[:path] / mcp:<id> / config:read|write */
export const WORKBENCH_EXTENSION_PERMISSIONS = [
  ...WORKBENCH_EXTENSION_PERMISSION_PREFIXES.map((p) => `${p}*`),
] as const;

export type WorkbenchExtensionApiVersion = 1;

export interface WorkbenchExtensionNavItem {
  id: string;
  label: string;
  path?: string;
  group?: string;
  slot?: 'modules' | 'observability-widget' | 'connector' | 'personal';
  icon?: string;
}

export interface WorkbenchExtensionManifest {
  schemaVersion?: typeof WORKBENCH_EXTENSION_SCHEMA_VERSION;
  apiVersion?: WorkbenchExtensionApiVersion;
  id: string;
  name: string;
  version: string;
  description?: string;
  moduleId: string;
  workbench: {
    group?: string;
    nav?: WorkbenchExtensionNavItem[];
  };
  nav?: WorkbenchExtensionNavItem[];
  ui: {
    mode: WorkbenchUiMode;
    entry: string;
    sandbox?: boolean;
  };
  mcp?: {
    servers?: string[];
  };
  skills?: string[];
  capabilities: WorkbenchExtensionCapability[];
  permissions?: string[];
  settingsSchema?: Record<string, unknown>;
  integrity?: {
    signature?: string;
    publisher?: string;
  };
}

export interface ManifestValidationResult {
  ok: boolean;
  errors: string[];
}

export const HOST_BRIDGE_METHODS = [
  'tools.list',
  'tools.call',
  'settings.getScoped',
  'artifact.open',
  'navigate',
  'notification.show',
] as const;
export type HostBridgeMethod = (typeof HOST_BRIDGE_METHODS)[number];

export interface HostBridgeRequest {
  protocolVersion: number;
  id: string;
  method: HostBridgeMethod;
  params?: Record<string, unknown>;
}

export interface HostBridgeResponse {
  protocolVersion: number;
  id: string;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

export interface HostBridgeValidationResult {
  ok: boolean;
  errors: string[];
}

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function findDangerousKeys(
  value: unknown,
  path: string,
  errors: string[]
): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      findDangerousKeys(item, `${path}[${index}]`, errors)
    );
    return;
  }
  if (!isPlainObject(value)) return;
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) {
      errors.push(`${path}.${key} 使用了禁止的危险字段名`);
      continue;
    }
    findDangerousKeys(value[key], `${path}.${key}`, errors);
  }
}

function isSafeEntry(value: string): boolean {
  if (!value || value.trim() !== value) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) {
    try {
      const url = new URL(value);
      return (
        url.protocol === 'https:' ||
        url.protocol === 'http:' ||
        url.protocol === 'app:' ||
        url.protocol === 'extension:'
      );
    } catch {
      return false;
    }
  }
  if (value.startsWith('/') || value.startsWith('\\')) return false;
  if (value.includes('..') || value.includes('\\')) return false;
  return true;
}

const ALLOWED_CAPABILITIES = new Set<string>(WORKBENCH_EXTENSION_CAPABILITIES);

export function validateWorkbenchExtensionManifest(
  input: unknown
): ManifestValidationResult {
  const errors: string[] = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['manifest 必须是对象'] };
  }
  findDangerousKeys(input, 'manifest', errors);
  const m = input;
  const requiredStrings = [
    ['id', m.id],
    ['name', m.name],
    ['version', m.version],
    ['moduleId', m.moduleId],
  ] as const;
  for (const [key, value] of requiredStrings) {
    if (typeof value !== 'string' || value.trim() === '') {
      errors.push(`${key} 必填且必须是非空字符串`);
    }
  }
  if (typeof m.id === 'string' && !/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(m.id)) {
    errors.push('id 只能包含字母/数字/._:- 且不能以符号开头');
  }
  if (
    typeof m.moduleId === 'string' &&
    !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(m.moduleId)
  ) {
    errors.push('moduleId 格式非法');
  }
  if (
    typeof m.version === 'string' &&
    !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(m.version)
  ) {
    errors.push('version 必须是 semver（如 1.2.3）');
  }
  if (
    m.schemaVersion !== undefined &&
    m.schemaVersion !== WORKBENCH_EXTENSION_SCHEMA_VERSION
  ) {
    errors.push(
      `schemaVersion 不兼容：期望 ${WORKBENCH_EXTENSION_SCHEMA_VERSION}，收到 ${String(m.schemaVersion)}`
    );
  }
  if (m.apiVersion !== undefined && m.apiVersion !== 1) {
    errors.push('apiVersion 不兼容：仅支持 1');
  }
  if (!isPlainObject(m.workbench)) {
    errors.push('workbench 必填且必须是对象');
  } else if (
    typeof m.workbench.group !== 'string' ||
    m.workbench.group.trim() === ''
  ) {
    errors.push('workbench.group 必填且必须是非空字符串');
  }

  const nav = [
    ...(isPlainObject(m.workbench) && Array.isArray(m.workbench.nav)
      ? m.workbench.nav
      : []),
    ...(Array.isArray(m.nav) ? m.nav : []),
  ];
  const navIds = new Set<string>();
  for (const item of nav) {
    if (!isPlainObject(item)) {
      errors.push('nav 条目必须是对象');
      continue;
    }
    const navId = item.id;
    if (typeof navId !== 'string' || navId.trim() === '') {
      errors.push('nav.id 必填');
    } else {
      if (CORE_LOCKED_NAV_IDS.includes(navId)) {
        errors.push(`nav.id「${navId}」属于核心锁定页面，禁止第三方覆盖`);
      }
      if (navIds.has(navId)) {
        errors.push(`nav.id「${navId}」重复`);
      }
      navIds.add(navId);
    }
    if (typeof item.label !== 'string' || item.label.trim() === '') {
      errors.push('nav.label 必填');
    }
    if (item.path !== undefined) {
      if (typeof item.path !== 'string' || !isSafeEntry(item.path)) {
        errors.push('nav.path 必须是不含 ../ 或危险协议的相对/安全路径');
      }
    }
  }

  if (!isPlainObject(m.ui)) {
    errors.push('ui 必填且必须是对象');
  } else {
    if (
      typeof m.ui.mode !== 'string' ||
      !(WORKBENCH_UI_MODES as readonly string[]).includes(m.ui.mode)
    ) {
      errors.push(`ui.mode 必须是 ${WORKBENCH_UI_MODES.join('/')} 之一`);
    }
    if (typeof m.ui.entry !== 'string' || !isSafeEntry(m.ui.entry)) {
      errors.push(
        'ui.entry 必填且必须是安全的相对路径或 https/http/app/extension URL'
      );
    }
  }

  if (m.mcp !== undefined) {
    if (!isPlainObject(m.mcp)) {
      errors.push('mcp 必须是对象');
    } else {
      if (
        m.mcp.servers !== undefined &&
        (!Array.isArray(m.mcp.servers) ||
          m.mcp.servers.some((s) => typeof s !== 'string' || s.trim() === ''))
      ) {
        errors.push('mcp.servers 必须是非空字符串数组');
      }
    }
  }
  if (
    m.skills !== undefined &&
    (!Array.isArray(m.skills) ||
      m.skills.some((s) => typeof s !== 'string' || s.trim() === ''))
  ) {
    errors.push('skills 必须是非空字符串数组');
  }

  if (!Array.isArray(m.capabilities)) {
    errors.push('capabilities 必填且必须是数组');
  } else {
    for (const cap of m.capabilities) {
      if (typeof cap !== 'string' || !ALLOWED_CAPABILITIES.has(cap)) {
        errors.push(`capability「${String(cap)}」不在允许集合内`);
      }
    }
  }

  if (m.permissions !== undefined) {
    if (!Array.isArray(m.permissions)) {
      errors.push('permissions 必须是数组');
    } else {
      for (const perm of m.permissions) {
        if (typeof perm !== 'string' || !isAllowedPermission(perm)) {
          errors.push(`permission「${String(perm)}」不合法`);
        }
      }
    }
  }

  if (m.settingsSchema !== undefined && !isPlainObject(m.settingsSchema)) {
    errors.push('settingsSchema 必须是对象');
  }
  if (m.integrity !== undefined) {
    if (!isPlainObject(m.integrity)) {
      errors.push('integrity 必须是对象');
    } else {
      for (const key of ['signature', 'publisher']) {
        if (
          m.integrity[key] !== undefined &&
          typeof m.integrity[key] !== 'string'
        ) {
          errors.push(`integrity.${key} 必须是字符串`);
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

export function isAllowedPermission(permission: string): boolean {
  if (!permission || permission.includes('..')) return false;
  if (/^network:[a-zA-Z0-9.-]+(?::\d+)?$/.test(permission)) return true;
  if (/^fs:(read|write)(?::[a-zA-Z0-9._/-]+)?$/.test(permission)) return true;
  if (/^mcp:[a-zA-Z0-9._-]+$/.test(permission)) return true;
  if (/^config:(read|write)$/.test(permission)) return true;
  return false;
}

/** 别名：兼容调用方按简洁名字导入 */
export const validateManifest = validateWorkbenchExtensionManifest;

export function validateHostBridgeRequest(
  input: unknown
): HostBridgeValidationResult {
  const errors: string[] = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['HostBridge 请求必须是对象'] };
  }
  findDangerousKeys(input, 'request', errors);
  if (input.protocolVersion !== HOST_BRIDGE_PROTOCOL_VERSION) {
    errors.push(
      `protocolVersion 不兼容：期望 ${HOST_BRIDGE_PROTOCOL_VERSION}，收到 ${String(input.protocolVersion)}`
    );
  }
  if (typeof input.id !== 'string' || input.id.trim() === '') {
    errors.push('请求 id 必填');
  }
  if (
    typeof input.method !== 'string' ||
    !(HOST_BRIDGE_METHODS as readonly string[]).includes(input.method)
  ) {
    errors.push(`method 必须是 ${HOST_BRIDGE_METHODS.join('/')} 之一`);
  }
  if (input.params !== undefined && !isPlainObject(input.params)) {
    errors.push('params 必须是对象');
  }
  return { ok: errors.length === 0, errors };
}
