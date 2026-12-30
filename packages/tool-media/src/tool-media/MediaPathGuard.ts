// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * MediaPathGuard — 路径安全守卫
 *
 * 所有 Media 工具在接收文件路径输入时，必须通过此守卫校验，
 * 防止 AI 传入越权路径（路径穿越、系统目录等）。
 */

import { resolve } from 'path';
import {
  canonicalizeWorkspacePath,
  containsPathTraversal,
  isPathWithin,
  resolveManagedMediaAllowedDirs,
} from '@openliri/infra/environment';
import { logSecurityBlock } from '@openliri/infra/security/SecurityAuditLogger';

/** 读取当前生效的允许目录（调用时解析，跟随运行期数据目录切换；与审批提示同源） */
export function getManagedMediaAllowedDirs(): readonly string[] {
  return resolveManagedMediaAllowedDirs();
}

/** 路径穿越可读标签（Issue #1235：按路径段识别，避免误伤合法文件名中的连续点） */
const PATH_TRAVERSAL_LABEL = '路径穿越 (../)';

/** 禁止的系统目录模式 */
const FORBIDDEN_PATTERNS = [
  /^[A-Z]:\\(Windows|System32|Program Files)/i, // Windows 系统目录
  /\/etc\//, // Unix 系统目录
  /\/dev\//, // Unix 设备
  /\/proc\//, // Unix 进程
];

export interface PathCheckResult {
  valid: boolean;
  path?: string;
  error?: string;
}

/** 原始输入是否包含路径穿越（复用统一判据 + 路径段级 `..` 检测） */
function hasPathTraversalSegment(inputPath: string): boolean {
  if (containsPathTraversal(inputPath)) return true;
  return inputPath.split(/[\\/]/).some((segment) => segment === '..');
}

/**
 * 识别"网络地址 / 伪协议"输入（`http(s)://`、`file://`、`data:` 等）。
 *
 * #2371（2026-12-30 产品决策）推广：服务端**不下载**网络文件 —— 本地文件一律用本地
 * 路径传入。此前这类入参落到 `resolve()` 后变成 `<cwd>\http:\...`，只在后续
 * `existsSync` 处表现为"文件不存在"，模型会反复换路径重试；这里在路径判定处
 * 一次性 fail-closed，并给出可照抄的替代写法。
 *
 * @returns 命中的协议名；本地路径（含 Windows 盘符 `C:\` / `C:/`）返回 `null`
 */
function remoteSchemeOf(inputPath: string): string | null {
  // Windows 盘符不是 URL 协议（`C:\a.png`、`C:/a.png`）
  if (/^[a-z]:[\\/]/i.test(inputPath)) return null;
  const schemePrefixed = /^([a-z][a-z0-9+.-]*):\/\//i.exec(inputPath);
  if (schemePrefixed) return schemePrefixed[1].toLowerCase();
  return /^data:/i.test(inputPath) ? 'data' : null;
}

/** 网络地址入参的拒绝结果（两个入口共用同一条文案） */
function rejectRemoteInput(inputPath: string, scheme: string): PathCheckResult {
  logSecurityBlock({
    kind: 'unauthorized_path',
    requestedPath: inputPath.slice(0, 200),
    detail: `拒绝网络地址（${scheme}）作为本地文件路径`,
  });
  return {
    valid: false,
    error:
      `不接受网络地址（${scheme}）作为文件路径: ${inputPath}\n` +
      '服务端不下载网络文件；本地文件请直接传本地文件路径（如 C:\\Users\\me\\Pictures\\a.png），' +
      '网络文件请先用下载工具保存到本地再传入。',
  };
}

/** 系统目录/穿越黑名单命中（两个入口共用，避免两份判据漂移） */
function findForbiddenPattern(
  inputPath: string,
  ...candidates: readonly string[]
): string | null {
  if (hasPathTraversalSegment(inputPath)) return PATH_TRAVERSAL_LABEL;
  for (const pattern of FORBIDDEN_PATTERNS) {
    if (
      pattern.test(inputPath) ||
      candidates.some((candidate) => pattern.test(candidate))
    ) {
      return String(pattern);
    }
  }
  return null;
}

/**
 * 只读工具的路径校验（2026-12-13，方案C）。
 *
 * 与 `resolveSafePath` 的唯一区别：**不要求落在媒体目录内**。
 * 理由：PDF 文本/OCR 抽取、文档检查、页面渲染与媒体元数据读取都是纯读能力，
 * 用户的文件常在 Downloads / 工作区，渲染页图落在 `~/.pyapp/temp`；
 * 同等的读文件能力 `file_read` 本身就没有目录边界。写盘（页面渲染图）仍由
 * `extractPdfPages` 固定落在 output 目录，本函数不放开任何写路径。
 * 系统目录黑名单与安全审计**保留**。
 */
export function resolveReadablePath(inputPath: string): PathCheckResult {
  if (!inputPath || typeof inputPath !== 'string') {
    return { valid: false, error: '路径不能为空' };
  }

  const remoteScheme = remoteSchemeOf(inputPath);
  if (remoteScheme) return rejectRemoteInput(inputPath, remoteScheme);

  const normalized = resolve(inputPath);
  // issue #2359：词法路径安全 ≠ 真实落点安全。工作区/临时区内的符号链接或
  // junction 可指向系统目录，故对规范化（realpath）结果重复同一黑名单判定。
  // 每个输入只规范化一次（canonicalizeWorkspacePath：目标不存在时回退最近存在祖先）。
  const canonical = canonicalizeWorkspacePath(normalized);
  const forbidden = findForbiddenPattern(inputPath, normalized, canonical);
  if (forbidden) {
    logSecurityBlock({
      kind: 'path_traversal',
      requestedPath: inputPath,
      detail: `命中禁止模式 ${forbidden}（规范化路径 ${canonical}）`,
    });
    return { valid: false, error: `路径包含禁止模式: ${forbidden}` };
  }
  return { valid: true, path: normalized };
}

/**
 * 校验并标准化路径
 * @param inputPath 用户/AI 传入的路径
 * @returns 校验结果，valid=true 时 path 为标准化绝对路径
 */
export function resolveSafePath(inputPath: string): PathCheckResult {
  if (!inputPath || typeof inputPath !== 'string') {
    return { valid: false, error: '路径不能为空' };
  }

  const remoteScheme = remoteSchemeOf(inputPath);
  if (remoteScheme) return rejectRemoteInput(inputPath, remoteScheme);

  const normalized = resolve(inputPath);

  // 1. 检测路径穿越
  const forbidden = findForbiddenPattern(inputPath, normalized);
  if (forbidden) {
    // 2-1（2026-09-03）：越权拦截统一审计
    logSecurityBlock({
      kind: 'path_traversal',
      requestedPath: inputPath,
      detail: `命中禁止模式 ${forbidden}`,
    });
    return { valid: false, error: `路径包含禁止模式: ${forbidden}` };
  }

  // 2. 校验是否在允许的基础目录内（调用时解析，跟随运行期数据目录切换）
  // BUG-4 修复：startsWith(resolve(base)) 无路径边界，base="media" 会误放行
  // "media2/x"（前缀碰撞）。改用 isPathWithin（带分隔符边界保护）。
  const allowedBaseDirs = resolveManagedMediaAllowedDirs();
  const isAllowed = allowedBaseDirs.some((base) =>
    isPathWithin(base, normalized)
  );

  if (!isAllowed) {
    // 2-1（2026-09-03）：越权拦截统一审计
    logSecurityBlock({
      kind: 'media_path',
      requestedPath: normalized,
      detail: '路径不在允许的基础目录范围内',
    });
    return {
      valid: false,
      // P1-2（2026-11-28）：错误里**列出允许目录** —— 原文案只说"不在允许范围"，
      // 模型只能反复换路径试（真机 session_mwz477wj251057474e 即因此空转）。
      error:
        `路径不在允许的目录范围内: ${normalized}\n` +
        `允许目录: ${allowedBaseDirs.join('、')}\n` +
        '提示: 生成图片请用 image_svg_generate / image_generate（产物落在允许目录）；工作区内文件可用 image 工具处理。',
    };
  }

  return { valid: true, path: normalized };
}
