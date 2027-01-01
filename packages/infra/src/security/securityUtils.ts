import { getLogger } from '@openliri/infra/monitoring';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

const logger = getLogger('security:utils');

function isDangerousCommand(command: string): boolean {
  const dangerousPatterns = [
    /^del\s/i,
    /^erase\s/i,
    /^format\s/i,
    /^rd\s/i,
    /^rmdir\s/i,
    /^rm\s/i,
    /^chmod\s/i,
    /^chown\s/i,
    /^kill\s/i,
    /^shutdown\s/i,
    /^reboot\s/i,
    /^nc\s/i,
    /^netcat\s/i,
    /^curl\s/i,
    /^wget\s/i,
    /[;&|]\s*rm\s/i,
    /[;&|]\s*del\s/i,
    /[;&|]\s*format\s/i,
    /^sudo\s/i,
    /^su\s/i,
    /^runas\s/i,
    /^mv\s/i,
    /^cp\s/i,
    /^move\s/i,
    /^copy\s/i,
    /^export\s/i,
    /^set\s/i,
    /^taskkill\s/i,
    /^ps\s/i,
    /^pkill\s/i,
  ];

  return dangerousPatterns.some((pattern) => pattern.test(command));
}

export function isPathTraversal(path: string): boolean {
  const traversalPatterns = [
    /\.\.\//,
    /\.\.\\/,
    /%2e%2e%2f/,
    /%2e%2e%5c/,
    /..%2f/,
    /..%5c/,
  ];
  return traversalPatterns.some((pattern) => pattern.test(path));
}

export function sanitizePath(path: string): string {
  let sanitized = path
    .replace(/\.\.\//g, '')
    .replace(/\.\.\\/g, '')
    .replace(/%2e%2e%2f/g, '')
    .replace(/%2e%2e%5c/g, '')
    .replace(/..%2f/g, '')
    .replace(/..%5c/g, '');

  if (sanitized.startsWith('/') || sanitized.startsWith('\\')) {
    sanitized = sanitized.slice(1);
  }

  return sanitized;
}

export function validateCommandArgs(args: string[]): {
  valid: boolean;
  error?: string;
} {
  for (const arg of args) {
    if (isPathTraversal(arg)) {
      return {
        valid: false,
        error: 'Path traversal detected in argument',
      };
    }

    if (
      arg.includes(';') ||
      arg.includes('|') ||
      arg.includes('&') ||
      arg.includes('`') ||
      arg.includes('$') ||
      arg.includes('>') ||
      arg.includes('<')
    ) {
      return {
        valid: false,
        error: 'Dangerous characters detected in argument',
      };
    }
  }

  return { valid: true };
}

export function preExecutionCheck(
  command: string,
  args: string[]
): {
  safe: boolean;
  warnings: string[];
  errors: string[];
} {
  const warnings: string[] = [];
  const errors: string[] = [];

  if (isDangerousCommand(command)) {
    warnings.push('Command "' + command + '" is potentially dangerous');
  }

  const validationResult = validateCommandArgs(args);
  if (!validationResult.valid && validationResult.error) {
    errors.push(validationResult.error);
  }

  return {
    safe: errors.length === 0,
    warnings,
    errors,
  };
}

export function sanitizeUnicode(input: string): string {
  return input
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\u202E\u202D]/g, '');
}

export function recursivelySanitizeUnicode(input: unknown): unknown {
  if (typeof input === 'string') {
    return sanitizeUnicode(input);
  } else if (Array.isArray(input)) {
    return input.map((item: unknown) => recursivelySanitizeUnicode(item));
  } else if (input !== null && typeof input === 'object') {
    const result: Record<string, unknown> = {};
    const obj = input as Record<string, unknown>;
    for (const key in obj) {
      result[key] = recursivelySanitizeUnicode(obj[key]);
    }
    return result;
  }
  return input;
}

export function sanitizeInput(input: unknown): unknown {
  if (typeof input === 'string') {
    return input
      .replace(/<script>/gi, '')
      .replace(/<\/script>/gi, '')
      .replace(/<[^>]+>/g, '');
  } else if (Array.isArray(input)) {
    return input.map((item: unknown) => sanitizeInput(item));
  } else if (input !== null && typeof input === 'object') {
    const result: Record<string, unknown> = {};
    const obj = input as Record<string, unknown>;
    for (const key in obj) {
      result[key] = sanitizeInput(obj[key]);
    }
    return result;
  }
  return input;
}

export function generateEncryptionKey(length: number = 32): Buffer {
  return randomBytes(length);
}

export function encrypt(
  plaintext: string,
  key: Buffer,
  options: {
    algorithm: string;
    keyLength: number;
    ivLength: number;
  } = { algorithm: 'aes-256-cbc', keyLength: 32, ivLength: 16 }
): { ciphertext: string; iv: string; authTag?: string } {
  const iv = randomBytes(options.ivLength);
  const cipher = createCipheriv(options.algorithm, key, iv);

  if (options.algorithm.includes('gcm')) {
    const encrypted = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    const authTag = (cipher as any).getAuthTag();
    return {
      ciphertext: encrypted.toString('base64'),
      iv: iv.toString('base64'),
      authTag: authTag.toString('base64'),
    };
  } else {
    const ciphertext = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    return {
      ciphertext: ciphertext.toString('base64'),
      iv: iv.toString('base64'),
    };
  }
}

export function decrypt(
  ciphertext: string,
  key: Buffer,
  iv: string,
  options: {
    algorithm: string;
    keyLength: number;
    ivLength: number;
  } = { algorithm: 'aes-256-cbc', keyLength: 32, ivLength: 16 },
  authTag?: string
): string {
  const ivBuffer = Buffer.from(iv, 'base64');
  const ciphertextBuffer = Buffer.from(ciphertext, 'base64');

  if (options.algorithm.includes('gcm') && authTag) {
    const decipher = createDecipheriv(options.algorithm, key, ivBuffer);
    (decipher as any).setAuthTag(Buffer.from(authTag, 'base64'));
    return (
      decipher.update(ciphertextBuffer).toString('utf8') +
      decipher.final('utf8')
    );
  } else {
    const decipher = createDecipheriv(options.algorithm, key, ivBuffer);
    return (
      decipher.update(ciphertextBuffer).toString('utf8') +
      decipher.final('utf8')
    );
  }
}
