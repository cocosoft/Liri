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
  isPathWithin,
  resolveManagedMediaAllowedDirs,
} from '@openliri/infra/environment';
import { logSecurityBlock } from '@openliri/infra/security/SecurityAuditLogger';

/** 允许的基础目录（与审批提示/路径预检同源：`resolveManagedMediaAllowedDirs`） */
const ALLOWED_BASE_DIRS = resolveManagedMediaAllowedDirs();

/** 读取本模块实际生效的允许目录（预检/执行期校验同一份，供测试与诊断使用） */
export function getManagedMediaAllowedDirs(): readonly string[] {
  return ALLOWED_BASE_DIRS;
}

/** 禁止的路径模式 */
const FORBIDDEN_PATTERNS = [
  /\.\./, // 路径穿越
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

/** 系统目录/穿越黑名单命中（两个入口共用，避免两份判据漂移） */
function findForbiddenPattern(
  inputPath: string,
  normalized: string
): RegExp | null {
  for (const pattern of FORBIDDEN_PATTERNS) {
    if (pattern.test(normalized) || pattern.test(inputPath)) return pattern;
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

  const normalized = resolve(inputPath);
  const forbidden = findForbiddenPattern(inputPath, normalized);
  if (forbidden) {
    logSecurityBlock({
      kind: 'path_traversal',
      requestedPath: inputPath,
      detail: `命中禁止模式 ${forbidden}`,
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

  // 2. 校验是否在允许的基础目录内
  // BUG-4 修复：startsWith(resolve(base)) 无路径边界，base="media" 会误放行
  // "media2/x"（前缀碰撞）。改用 isPathWithin（带分隔符边界保护）。
  const isAllowed = ALLOWED_BASE_DIRS.some((base) =>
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
        `允许目录: ${ALLOWED_BASE_DIRS.join('、')}\n` +
        '提示: 生成图片请用 image_svg_generate / image_generate（产物落在允许目录）；工作区内文件可用 image 工具处理。',
    };
  }

  return { valid: true, path: normalized };
}
