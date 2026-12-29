/**
 * 路径验证增强
 * 提供细粒度路径权限控制
 */

import { homedir } from 'os';
import { isAbsolute, resolve, dirname } from 'path';
import {
  canonicalizeWorkspacePath,
  isPathWithin,
  resolveProjectRoot,
} from '@openliri/infra/environment';
import {
  PathValidationRule,
  ValidationResult,
  PathValidationConfig,
  FileOperationType,
} from './types.js';
import {
  isWriteProtected,
  getWriteProtectionReason,
} from '../files/ProtectedPaths';

const WINDOWS_DRIVE_ROOT_REGEX = /^[a-zA-Z]:\\?$/;
const WINDOWS_DRIVE_CHILD_REGEX = /^[a-zA-Z]:\\?[a-zA-Z0-9_]+$/;

export function expandTilde(path: string): string {
  if (
    path === '~' ||
    path.startsWith('~/') ||
    (process.platform === 'win32' && path.startsWith('~\\'))
  ) {
    return homedir() + path.slice(1);
  }
  return path;
}

export function isDangerousRemovalPath(resolvedPath: string): boolean {
  const forwardSlashed = resolvedPath.replace(/[\\/]+/g, '/');

  if (forwardSlashed === '*' || forwardSlashed.endsWith('/*')) {
    return true;
  }

  const normalizedPath =
    forwardSlashed === '/' ? forwardSlashed : forwardSlashed.replace(/\/$/, '');

  if (normalizedPath === '/') {
    return true;
  }

  if (WINDOWS_DRIVE_ROOT_REGEX.test(normalizedPath)) {
    return true;
  }

  const normalizedHome = homedir().replace(/[\\/]+/g, '/');
  if (normalizedPath === normalizedHome) {
    return true;
  }

  const parentDir = dirname(normalizedPath);
  if (parentDir === '/') {
    return true;
  }

  if (WINDOWS_DRIVE_CHILD_REGEX.test(normalizedPath)) {
    return true;
  }

  return false;
}

export class PathValidator {
  private rules: PathValidationRule[] = [];
  private allowedPaths: string[] = [];
  private deniedPaths: string[] = [];

  constructor(config?: PathValidationConfig) {
    if (config) {
      // #path-root：允许/拒绝根统一 realpath 规范化，防符号链接/junction 逃逸
      this.allowedPaths = config.allowedPaths.map((p) =>
        canonicalizeWorkspacePath(resolve(expandTilde(p)))
      );
      this.deniedPaths = config.deniedPaths.map((p) =>
        canonicalizeWorkspacePath(resolve(expandTilde(p)))
      );
    }
  }

  addRule(rule: PathValidationRule): void {
    this.rules.push(rule);
  }

  validate(path: string, operation: FileOperationType): ValidationResult {
    const expandedPath = expandTilde(path);
    const absolutePath = isAbsolute(expandedPath)
      ? resolve(expandedPath)
      : resolve(resolveProjectRoot(), expandedPath);
    const canonicalPath = canonicalizeWorkspacePath(absolutePath);

    if (
      (operation === 'write' || operation === 'delete') &&
      (isWriteProtected(canonicalPath) ||
        isWriteProtected(absolutePath))
    ) {
      return {
        allowed: false,
        reason:
          getWriteProtectionReason(canonicalPath) ||
          getWriteProtectionReason(absolutePath),
      };
    }

    for (const deniedPath of this.deniedPaths) {
      if (isPathWithin(deniedPath, canonicalPath)) {
        return {
          allowed: false,
          reason: `Path '${path}' is in denied list`,
        };
      }
    }

    if (operation === 'delete' && isDangerousRemovalPath(canonicalPath)) {
      return {
        allowed: false,
        reason: `Dangerous removal operation on critical path: '${canonicalPath}'`,
      };
    }

    for (const rule of this.rules) {
      if (this.matches(canonicalPath, rule.pattern)) {
        const allowed =
          operation === 'read'
            ? rule.allowRead
            : operation === 'write'
              ? rule.allowWrite
              : operation === 'execute'
                ? rule.allowExecute
                : operation === 'delete'
                  ? rule.allowDelete
                  : false;

        return {
          allowed,
          reason: allowed ? undefined : `Rule denied ${operation} on '${path}'`,
          rule,
        };
      }
    }

    const isInAllowedPath = this.allowedPaths.some((allowedPath) =>
      isPathWithin(allowedPath, canonicalPath)
    );

    if (isInAllowedPath) {
      return { allowed: true };
    }

    return {
      allowed: false,
      reason: `Path '${path}' is not in allowed paths`,
    };
  }

  validateRead(path: string): ValidationResult {
    return this.validate(path, 'read');
  }

  validateWrite(path: string): ValidationResult {
    return this.validate(path, 'write');
  }

  validateExecute(path: string): ValidationResult {
    return this.validate(path, 'execute');
  }

  validateDelete(path: string): ValidationResult {
    return this.validate(path, 'delete');
  }

  private matches(path: string, pattern: string | RegExp): boolean {
    if (typeof pattern === 'string') {
      if (isAbsolute(pattern)) {
        const canonicalPattern = canonicalizeWorkspacePath(
          expandTilde(pattern)
        );
        return isPathWithin(canonicalPattern, path);
      }
      return path.startsWith(pattern) || path === pattern;
    }
    return pattern.test(path);
  }

  clearRules(): void {
    this.rules = [];
  }

  getRules(): PathValidationRule[] {
    return [...this.rules];
  }
}

export function createDefaultPathValidator(
  config?: PathValidationConfig
): PathValidator {
  const validator = new PathValidator(config);

  validator.addRule({
    pattern: /^\/tmp[\\/]/,
    allowRead: true,
    allowWrite: true,
    allowExecute: false,
    allowDelete: true,
  });

  validator.addRule({
    pattern: /[\\/]node_modules[\\/]/,
    allowRead: true,
    allowWrite: false,
    allowExecute: false,
    allowDelete: false,
  });

  validator.addRule({
    pattern: /[\\/]\.git[\\/]/,
    allowRead: true,
    allowWrite: false,
    allowExecute: false,
    allowDelete: false,
  });

  return validator;
}
