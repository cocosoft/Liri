/**
 * 已退休双轨金丝雀策略的测试夹具（仅测试使用）。
 *
 * 生产代码 v0.5.0 已删除 SessionCanaryPolicy/SessionCanaryPolicyStore；
 * 旧内核测试仍通过这些夹具构造历史策略文件并断言存储行为。
 */
import fs from 'node:fs/promises';
import path from 'node:path';

export const SESSION_FACT_SOURCE = {
  legacy: 'legacy',
  kernel: 'kernel',
} as const;

export type SessionFactSource =
  (typeof SESSION_FACT_SOURCE)[keyof typeof SESSION_FACT_SOURCE];

export const SESSION_CANARY_MODE = {
  off: 'off',
  allowlist: 'allowlist',
  newSessions: 'new-sessions',
  all: 'all',
} as const;

export type SessionCanaryMode =
  (typeof SESSION_CANARY_MODE)[keyof typeof SESSION_CANARY_MODE];

export interface SessionCanaryPolicy {
  mode: SessionCanaryMode;
  allowlist: string[];
  disableList: string[];
  switched: string[];
}

export const DEFAULT_SESSION_CANARY_POLICY: SessionCanaryPolicy = {
  mode: SESSION_CANARY_MODE.off,
  allowlist: [],
  disableList: [],
  switched: [],
};

function normalize(policy: Partial<SessionCanaryPolicy>): SessionCanaryPolicy {
  const list = (v: unknown): string[] =>
    Array.isArray(v)
      ? [...new Set(v.filter((x): x is string => typeof x === 'string'))].sort()
      : [];
  const mode =
    policy.mode &&
    Object.values(SESSION_CANARY_MODE).includes(policy.mode as SessionCanaryMode)
      ? (policy.mode as SessionCanaryMode)
      : SESSION_CANARY_MODE.off;
  return {
    mode,
    allowlist: list(policy.allowlist),
    disableList: list(policy.disableList),
    switched: list(policy.switched),
  };
}

export class SessionCanaryPolicyStore {
  constructor(private readonly filePath: string) {}

  async load(): Promise<SessionCanaryPolicy> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf-8');
      return normalize(JSON.parse(raw) as Partial<SessionCanaryPolicy>);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ...DEFAULT_SESSION_CANARY_POLICY };
      }
      throw err;
    }
  }

  private async saveInternal(policy: SessionCanaryPolicy) {
    const normalized = normalize(policy);
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await fs.writeFile(
      this.filePath,
      JSON.stringify(normalized, null, 2),
      'utf-8'
    );
    return normalized;
  }

  async save(policy: SessionCanaryPolicy): Promise<SessionCanaryPolicy> {
    return this.saveInternal(policy);
  }

  async disableSession(sessionId: string): Promise<SessionCanaryPolicy> {
    const current = await this.load();
    return this.saveInternal({
      ...current,
      disableList: [...current.disableList, sessionId],
      switched: current.switched.filter((id) => id !== sessionId),
    });
  }

  async enableSession(sessionId: string): Promise<SessionCanaryPolicy> {
    const current = await this.load();
    return this.saveInternal({
      ...current,
      disableList: current.disableList.filter((id) => id !== sessionId),
    });
  }

  async markSwitched(sessionId: string): Promise<SessionCanaryPolicy> {
    const current = await this.load();
    if (current.switched.includes(sessionId)) return current;
    return this.saveInternal({
      ...current,
      switched: [...current.switched, sessionId],
    });
  }
}
