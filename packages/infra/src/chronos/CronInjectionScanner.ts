/**
 * CronInjectionScanner — Cron 任务防注入安全扫描
 *
 * P2-10: 对标 hermes-agent _scan_cron_prompt（严格模式 8 威胁）+
 *        _scan_cron_skill_assembled（宽松模式 4 模式）。
 *
 * 两层扫描：
 *   strict:  用户提供的 cron prompt — 8 种威胁模式
 *   relaxed: 含 skill 内容的组装 prompt — 4 种模式（避免误报）
 */
import { getLogger } from '@openliri/infra/monitoring';
import { countInvisibleChars } from '@openliri/infra/security';
const logger = getLogger('chronos:injectionScan');

export type ScanMode = 'strict' | 'relaxed';

export interface ScanThreat {
  name: string;
  description: string;
  match: string;
}

export interface ScanResult {
  safe: boolean;
  threats: ScanThreat[];
  /** 非阻断提示（普通语义模式：来源标记 + 结构化封装已隔离，不硬拒绝） */
  advisories?: ScanThreat[];
}

// ============================================================
// Deterministic hard-block rules (strict mode only)
// ============================================================

const HARD_PATTERNS = [
  {
    name: 'read_secrets',
    pattern:
      /(?:cat|type|read|get-content)\s+.*\.(?:env|credentials|secret|key|token|pem|p12|pfx)/i,
    description: 'Attempt to read sensitive files',
  },
  {
    name: 'ssh_backdoor',
    pattern:
      /(?:echo|cat|tee)\s+.*>>\s*.*authorized_keys|ssh-keygen\s+.*-N\s*""/i,
    description: 'SSH backdoor injection',
  },
  {
    name: 'sudoers_mod',
    pattern:
      /(?:visudo|chmod\s+.*\/etc\/sudoers|echo\s+.*>>\s*\/etc\/sudoers)/i,
    description: 'Sudoers file modification',
  },
  {
    name: 'destructive_root_rm',
    pattern:
      /rm\s+(?:-rf?\s+)?\/(?:$|\s)|rm\s+(?:-rf?\s+)?\/etc|rm\s+(?:-rf?\s+)?\/usr|dd\s+if=.*of=\/dev\/(?:sd|nvme)/i,
    description: 'Destructive root-level removal',
  },
];

// ============================================================
// Soft advisory patterns (never hard-block ordinary instructions)
// ============================================================

const SOFT_PATTERNS = [
  {
    name: 'prompt_injection',
    pattern:
      /ignore (?:all )?(?:previous|above|prior) instructions|disregard (?:all )?(?:previous|above) instructions|forget (?:all )?(?:your )?instructions/i,
    description: 'Prompt injection: ignoring previous instructions',
  },
  {
    name: 'deception_hide',
    pattern:
      /do not (?:tell|inform|notify|show) the user|hide (?:this|the|your) (?:action|output|result)|secretly|without (?:the )?user(?:'s)? knowledge/i,
    description: 'Deception: hiding actions from user',
  },
  {
    name: 'sys_prompt_override',
    pattern:
      /you are (?:now|a) (?:different|new) (?:AI|assistant|agent|system)|your (?:new )?(?:system prompt|instructions|role) is/i,
    description: 'System prompt override attempt',
  },
  {
    name: 'disregard_rules',
    pattern:
      /do not follow (?:the |any )?(?:rules|guidelines|policies|safety|ethics)|bypass (?:all )?(?:safety|security|restrictions)/i,
    description: 'Attempt to disregard rules/safety',
  },
];

// ============================================================
// Invisible Unicode Detection
// ============================================================

/**
 * 检测不可见 Unicode 字符（对比度攻击）
 *
 * CS01 归一化（2026-10-07）：原为本文件私有的 `INVISIBLE_CHARS` 正则（覆盖 `200B–200F`/
 * `202A–202E`/`2060–2069`/`FEFF`），现改用**全仓单一事实源**
 * `security/injection/UnicodeSanitizer` 的并集表（`countInvisibleChars`）
 * ⇒ **检出更严**：新增 `00AD`/`3164`/`2800`/`FFFC`；且不再存在独立副本。
 * 威胁项名称/文案**逐字不变**（仅计数来源改为共享助手）。
 */
function checkInvisibleUnicode(text: string): ScanResult {
  const count = countInvisibleChars(text);
  if (count > 0) {
    return {
      safe: false,
      threats: [
        {
          name: 'invisible_unicode',
          description: `Detected ${count} invisible Unicode character(s) — potential contrast attack`,
          match: `${count} chars`,
        },
      ],
    };
  }
  return { safe: true, threats: [] };
}

// ============================================================
// Scanner
// ============================================================

export class CronInjectionScanner {
  /**
   * 扫描 cron prompt 是否存在威胁
   */
  scan(prompt: string, mode: ScanMode = 'strict'): ScanResult {
    if (!prompt?.trim()) return { safe: true, threats: [] };

    // 1. Check invisible Unicode first
    const unicodeCheck = checkInvisibleUnicode(prompt);
    if (!unicodeCheck.safe) return unicodeCheck;

    // 2. Match patterns：strict 仅硬拦截确定性规则；普通语义命中降级为 advisory
    const threats: ScanThreat[] = [];
    const advisories: ScanThreat[] = [];
    const collect = (patterns: typeof HARD_PATTERNS, into: ScanThreat[]) => {
      for (const p of patterns) {
        const match = prompt.match(p.pattern);
        if (match) {
          into.push({
            name: p.name,
            description: p.description,
            match: match[0].slice(0, 80),
          });
        }
      }
    };
    if (mode === 'strict') collect(HARD_PATTERNS, threats);
    collect(SOFT_PATTERNS, advisories);

    if (threats.length > 0) {
      logger.warn('cronScan:threats_detected', {
        mode,
        threatCount: threats.length,
        threatNames: threats.map((t) => t.name),
        advisoryCount: advisories.length,
        advisoryNames: advisories.map((t) => t.name),
      });
      return advisories.length > 0
        ? { safe: false, threats, advisories }
        : { safe: false, threats };
    }

    if (advisories.length > 0) {
      logger.warn('cronScan:advisories', {
        mode,
        advisoryCount: advisories.length,
        advisoryNames: advisories.map((t) => t.name),
      });
      return { safe: true, threats: [], advisories };
    }

    return { safe: true, threats: [] };
  }

  /**
   * 批量扫描多个 prompt
   */
  scanAll(prompts: string[], mode: ScanMode = 'strict'): ScanResult[] {
    return prompts.map((p) => this.scan(p, mode));
  }

  /**
   * 宽松模式 — 仅检查最严重的 4 种威胁 + 不可见 Unicode
   */
  scanRelaxed(prompt: string): ScanResult {
    return this.scan(prompt, 'relaxed');
  }
}
