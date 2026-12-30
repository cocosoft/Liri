/**
 * W2：扩展作用域存储（plugin-data/<extensionId>/）。
 *
 * 扩展只能读写自己的目录，不能访问主 app.db / events.jsonl；
 * 卸载时宿主可选择保留或 purge。Key 走严格白名单，防止路径穿越。
 */

import {
  mkdir,
  readFile,
  readdir,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { HostBridgeImplementation } from '@openliri/workbench-sdk';

const EXTENSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

function assertSafeKey(key: string): void {
  if (!KEY_RE.test(key) || key.includes('..')) {
    throw new Error(`Invalid extension storage key: ${key}`);
  }
}

export class ExtensionStorage {
  private readonly root: string;

  constructor(
    private readonly baseDir: string,
    readonly extensionId: string
  ) {
    if (!EXTENSION_ID_RE.test(extensionId) || extensionId.includes('..')) {
      throw new Error(`Invalid extension id: ${extensionId}`);
    }
    const resolvedBase = resolve(baseDir);
    const root = resolve(resolvedBase, extensionId);
    if (
      root !== join(resolvedBase, extensionId) ||
      !root.startsWith(resolvedBase + sep)
    ) {
      throw new Error(`Extension storage path escaped base: ${extensionId}`);
    }
    this.root = root;
  }

  private pathFor(key: string): string {
    assertSafeKey(key);
    const target = resolve(this.root, `${key}.json`);
    if (!target.startsWith(this.root + sep)) {
      throw new Error(`Extension storage path escaped root: ${key}`);
    }
    return target;
  }

  async get(key: string): Promise<unknown | null> {
    const target = this.pathFor(key);
    try {
      const raw = await readFile(target, 'utf8');
      return JSON.parse(raw) as unknown;
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error as { code?: string }).code === 'ENOENT'
      ) {
        return null;
      }
      throw error;
    }
  }

  async set(key: string, value: unknown): Promise<void> {
    const target = this.pathFor(key);
    await mkdir(this.root, { recursive: true });
    await writeFile(target, JSON.stringify(value), 'utf8');
  }

  async delete(key: string): Promise<boolean> {
    const target = this.pathFor(key);
    try {
      await unlink(target);
      return true;
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error as { code?: string }).code === 'ENOENT'
      ) {
        return false;
      }
      throw error;
    }
  }

  async list(): Promise<string[]> {
    try {
      const entries = await readdir(this.root, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
        .map((entry) => entry.name.slice(0, -'.json'.length))
        .filter((key) => KEY_RE.test(key) && !key.includes('..'))
        .sort();
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        (error as { code?: string }).code === 'ENOENT'
      ) {
        return [];
      }
      throw error;
    }
  }

  /** 物理删除该扩展的全部作用域数据（用户卸载时勾选“同时清理数据”才调用）。 */
  async purge(): Promise<void> {
    await rm(this.root, { recursive: true, force: true });
  }

  toHostBridgeImplementation(): HostBridgeImplementation {
    return {
      getStorage: ({ key }) => this.get(key),
      setStorage: ({ key, value }) => this.set(key, value),
      deleteStorage: ({ key }) => this.delete(key),
      listStorage: () => this.list(),
    };
  }
}
