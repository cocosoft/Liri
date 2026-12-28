/**
 * LogRedact 日志脱敏
 * 对标 CC 的日志脱敏能力
 */

/**
 * 脱敏模式
 */
export interface RedactPattern {
  name: string;
  pattern: RegExp;
  replacement: string;
}

/**
 * 脱敏配置
 */
export interface LogRedactConfig {
  enabled: boolean;
  patterns: RedactPattern[];
  maskChar: string;
}

/**
 * 默认敏感模式
 */
const DEFAULT_PATTERNS: RedactPattern[] = [
  {
    name: 'api-key',
    pattern: /(api[_-]?key|apikey)['":]\s*['"]?([^'"\s,}]+)/gi,
    replacement: '$1: ***REDACTED***',
  },
  {
    name: 'url-key-param',
    // URL/WS 查询参数中的 key= 值（如 Gemini Live `wss://...?key=AIza...`）
    pattern: /([?&]key=)[^&\s'"}]+/gi,
    replacement: '$1***REDACTED***',
  },
  {
    name: 'token',
    pattern: /(token|bearer)['":]\s*['"]?([^'"\s,}]+)/gi,
    replacement: '$1: ***REDACTED***',
  },
  {
    name: 'password',
    pattern: /(password|passwd)['":]\s*['"]?([^'"\s,}]+)/gi,
    replacement: '$1: ***REDACTED***',
  },
  {
    name: 'secret',
    pattern: /(secret)['":]\s*['"]?([^'"\s,}]+)/gi,
    replacement: '$1: ***REDACTED***',
  },
  {
    name: 'authorization-header',
    pattern: /(authorization|auth):\s*['"]?([^'"\s\r\n,}]+)/gi,
    replacement: '$1: ***REDACTED***',
  },
  {
    name: 'jwt',
    pattern: /eyJ[a-zA-Z0-9_-]+\.eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/g,
    replacement: '***JWT_REDACTED***',
  },
  {
    name: 'private-key',
    pattern:
      /-----BEGIN (RSA |EC )?PRIVATE KEY-----[\s\S]*?-----END (RSA |EC )?PRIVATE KEY-----/g,
    replacement: '***PRIVATE_KEY_REDACTED***',
  },
  {
    name: 'credit-card',
    // 2026-12-26（根因修复）：原正则 `\b(\d{4}[-\s]?){3}\d{4}\b` 会命中
    // tokenCalibration 的长小数（0.657455123456789）⇒ 替换出 `****-****-****`
    // 破坏结构化日志 JSON。要求 4 组之间必须有分隔符，且前后不是数字/小数点。
    pattern: /(?<![\d.])(?:\d{4}[ -]){3}\d{4}(?![\d.])/g,
    // P2 修复（2026-08-14 排查）：原 replacement 为 '****-****-****-${1}'——
    // `${1}` 在 String.replace 中不是特殊模式（特殊的是 `$1`），按字面残留到日志
    // （证据：raw: 3.****-****-****-${1}）。改为纯掩码，去除占位符残留。
    replacement: '****-****-****',
  },
  {
    name: 'sk-api-key',
    pattern: /sk-[A-Za-z0-9_-]{8,}/g,
    replacement: 'sk-***REDACTED***',
  },
];

/**
 * 日志脱敏器
 */
export class LogRedact {
  private config: LogRedactConfig;

  constructor(config?: Partial<LogRedactConfig>) {
    this.config = {
      enabled: config?.enabled !== false,
      patterns: config?.patterns || [...DEFAULT_PATTERNS],
      maskChar: config?.maskChar || '*',
    };
  }

  /**
   * 脱敏日志行
   */
  redact(line: string): string {
    if (!this.config.enabled) return line;

    let result = line;

    for (const rp of this.config.patterns) {
      result = result.replace(rp.pattern, rp.replacement);
    }

    return result;
  }

  /**
   * 2026-12-26：结构化对象脱敏（在 JSON.stringify 之前调用）。
   *
   * 只改写字符串值；数值/布尔/null 原样保留 ⇒ 序列化后的 JSON 始终合法，
   * 避免正则在已序列化 JSON 文本上替换出未转义字符/破坏数值字面量。
   */
  redactJsonValue<T>(value: T): T {
    if (!this.config.enabled) return value;
    if (typeof value === 'string') return this.redact(value) as T;
    if (Array.isArray(value)) {
      return value.map((item) => this.redactJsonValue(item)) as T;
    }
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(
        value as Record<string, unknown>
      )) {
        if (
          key === '__proto__' ||
          key === 'prototype' ||
          key === 'constructor'
        ) {
          continue;
        }
        if (item === undefined || typeof item === 'function') continue;
        out[key] = this.redactJsonValue(item);
      }
      return out as T;
    }
    return value;
  }

  /**
   * 脱敏数组
   */
  redactArray(lines: string[]): string[] {
    return lines.map((line) => this.redact(line));
  }

  /**
   * 添加脱敏模式
   */
  addPattern(pattern: RedactPattern): void {
    this.config.patterns.push(pattern);
  }

  /**
   * 重置为默认模式
   */
  resetPatterns(): void {
    this.config.patterns = [...DEFAULT_PATTERNS];
  }

  /**
   * 获取配置
   */
  getConfig(): LogRedactConfig {
    return { ...this.config, patterns: [...this.config.patterns] };
  }
}

export const logRedact = new LogRedact();
