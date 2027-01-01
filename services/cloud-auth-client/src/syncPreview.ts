export type RedactionReason =
  | 'sensitive-key'
  | 'local-path'
  | 'secret-token'
  | 'circular'
  | 'max-depth';

export interface Redaction {
  path: string;
  reason: RedactionReason;
}

export interface SyncPreview {
  preview: unknown;
  redactions: Redaction[];
  totalRedactions: number;
}

const SENSITIVE_KEY_PATTERN =
  /^(password|passwd|pwd|secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|authorization|cookie|set-cookie|private[_-]?key|credentials?|client[_-]?secret|session[_-]?secret|env|environment)$/i;

const LOCAL_PATH_PATTERN =
  /(?:[A-Za-z]:\\(?:[^\\\s"']+\\)*[^\s"']*|\/(?:Users|home|root|private|var\/folders)\/[^\s"']*|\\\\[^\s\\"']+\\[^\s"']*)/g;

const SECRET_TOKEN_PATTERN =
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*\b|\b(?:sk|pk|ghp|gho|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/g;

const MAX_DEPTH = 20;

function redactString(
  value: string,
  path: string,
  redactions: Redaction[]
): string {
  let result = value.replace(LOCAL_PATH_PATTERN, '[local-path]');
  if (result !== value) {
    redactions.push({ path, reason: 'local-path' });
  }
  const beforeToken = result;
  result = result.replace(SECRET_TOKEN_PATTERN, '[secret-token]');
  if (result !== beforeToken) {
    redactions.push({ path, reason: 'secret-token' });
  }
  return result;
}

function walk(
  value: unknown,
  path: string,
  redactions: Redaction[],
  seen: WeakSet<object>,
  depth: number
): unknown {
  if (depth > MAX_DEPTH) {
    redactions.push({ path, reason: 'max-depth' });
    return '[max-depth]';
  }
  if (typeof value === 'string') {
    return redactString(value, path, redactions);
  }
  if (
    value === null ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry, index) =>
      walk(entry, `${path}[${index}]`, redactions, seen, depth + 1)
    );
  }
  if (typeof value === 'object') {
    if (seen.has(value)) {
      redactions.push({ path, reason: 'circular' });
      return '[circular]';
    }
    seen.add(value);
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(
      value as Record<string, unknown>
    )) {
      const childPath = path ? `${path}.${key}` : key;
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        redactions.push({ path: childPath, reason: 'sensitive-key' });
        output[key] = '[redacted]';
        continue;
      }
      output[key] = walk(entry, childPath, redactions, seen, depth + 1);
    }
    seen.delete(value);
    return output;
  }
  return value;
}

/**
 * 本地同步预览/脱敏：只在本机遍历待上传数据，返回脱敏副本与命中记录。
 * 非敏感普通文本保持不变；不会修改原始对象（LF07）。
 */
export function redactForCloudUpload(input: unknown): SyncPreview {
  const redactions: Redaction[] = [];
  const preview = walk(input, '', redactions, new WeakSet<object>(), 0);
  return {
    preview,
    redactions,
    totalRedactions: redactions.length,
  };
}
