import type { CloudTokens, CloudTokenStore } from './types';

/**
 * 仅用于测试/内存会话。持久化时必须注入基于 OS 安全存储（Keychain/DPAPI/Secret Service）
 * 的 CloudTokenStore 实现，禁止把 refresh token 写入明文配置或日志（LF05）。
 */
export class MemoryTokenStore implements CloudTokenStore {
  private readonly values = new Map<string, CloudTokens>();

  async load(key: string): Promise<CloudTokens | null> {
    const value = this.values.get(key);
    return value ? { ...value } : null;
  }

  async save(key: string, tokens: CloudTokens): Promise<void> {
    this.values.set(key, { ...tokens });
  }

  async clear(key: string): Promise<void> {
    this.values.delete(key);
  }
}
