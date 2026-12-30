/**
 * W6：扩展 Badcase 反馈本机收件箱。
 *
 * 仅持久化已脱敏 JSON 到宿主数据目录；不上传、不执行、不覆盖既有文件。
 */
import {
  mkdir,
  readFile,
  readdir,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, resolve, sep } from 'node:path';

export interface SavedExtensionFeedback {
  id: string;
  savedAt: string;
  path: string;
}

export class ExtensionFeedbackInbox {
  private readonly root: string;

  constructor(baseDir: string) {
    this.root = resolve(baseDir);
  }

  async save(redactedJson: string): Promise<SavedExtensionFeedback> {
    const id = `ef_${Date.now()}_${randomUUID().slice(0, 8)}`;
    await mkdir(this.root, { recursive: true });
    const target = resolve(this.root, `${id}.json`);
    if (!target.startsWith(this.root + sep)) {
      throw new Error('extension feedback path escaped inbox');
    }
    await writeFile(target, redactedJson, 'utf8');
    return { id, savedAt: new Date().toISOString(), path: target };
  }

  async list(): Promise<
    Array<{
      id: string;
      size: number;
      modifiedAt: string;
      eventCount?: number;
      note?: string;
    }>
  > {
    try {
      const entries = await readdir(this.root, { withFileTypes: true });
      const items: Array<{
        id: string;
        size: number;
        modifiedAt: string;
        eventCount?: number;
        note?: string;
      }> = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const id = entry.name.slice(0, -'.json'.length);
        if (!/^[A-Za-z0-9_-]+$/u.test(id)) continue;
        const info = await stat(join(this.root, entry.name));
        let eventCount: number | undefined;
        let note: string | undefined;
        try {
          const parsed = JSON.parse(
            await readFile(join(this.root, entry.name), 'utf8')
          ) as { eventCount?: unknown; note?: unknown };
          if (typeof parsed.eventCount === 'number') {
            eventCount = parsed.eventCount;
          }
          if (typeof parsed.note === 'string' && parsed.note.trim()) {
            note = parsed.note.trim().slice(0, 200);
          }
        } catch {
          // @ignore-catch — 单条反馈损坏不阻断其它条目列表
        }
        items.push({
          id,
          size: info.size,
          modifiedAt: info.mtime.toISOString(),
          ...(eventCount !== undefined ? { eventCount } : {}),
          ...(note ? { note } : {}),
        });
      }
      return items.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
    } catch {
      // @ignore-catch — 收件箱目录不存在时视为空列表
      return [];
    }
  }

  async read(id: string): Promise<string | null> {
    const target = feedbackInboxFilePath(this.root, id);
    try {
      return await readFile(target, 'utf8');
    } catch {
      // @ignore-catch — 文件不存在返回 null 由路由层转 404
      return null;
    }
  }

  async delete(id: string): Promise<boolean> {
    const target = feedbackInboxFilePath(this.root, id);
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

  resolveRoot(): string {
    return this.root;
  }
}

export function feedbackInboxFilePath(root: string, id: string): string {
  if (!/^[A-Za-z0-9_-]+$/u.test(id)) {
    throw new Error(`invalid feedback id: ${id}`);
  }
  return join(resolve(root), `${id}.json`);
}
