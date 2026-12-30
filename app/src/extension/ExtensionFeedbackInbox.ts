/**
 * W6：扩展 Badcase 反馈本机收件箱。
 *
 * 仅持久化已脱敏 JSON 到宿主数据目录；不上传、不执行、不覆盖既有文件。
 */
import { mkdir, writeFile } from 'node:fs/promises';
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
