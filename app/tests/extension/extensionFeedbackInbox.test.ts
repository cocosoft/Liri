/**
 * W6：扩展反馈本机收件箱（脱敏 JSON 持久化与路径边界）。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ExtensionFeedbackInbox,
  feedbackInboxFilePath,
} from '../../src/extension/ExtensionFeedbackInbox';

describe('ExtensionFeedbackInbox（W6）', () => {
  it('写入脱敏 JSON 并返回唯一 id/路径；拒绝非法 id 路径', async () => {
    const base = mkdtempSync(join(tmpdir(), 'liri-ef-'));
    try {
      const inbox = new ExtensionFeedbackInbox(base);
      const saved = await inbox.save('{"eventCount":1}');
      expect(saved.id.startsWith('ef_')).toBe(true);
      expect(saved.path.startsWith(base)).toBe(true);
      expect(readFileSync(saved.path, 'utf8')).toBe('{"eventCount":1}');
      expect(inbox.resolveRoot()).toBe(join(base));
      expect(() => feedbackInboxFilePath(base, '../escape')).toThrow();
      const second = await inbox.save('{"eventCount":2}');
      expect(second.id).not.toBe(saved.id);
      const items = await inbox.list();
      expect(items.map((item) => item.id)).toContain(saved.id);
      expect(items.find((item) => item.id === saved.id)?.eventCount).toBe(1);
      expect(await inbox.read(saved.id)).toBe('{"eventCount":1}');
      expect(await inbox.read('missing')).toBeNull();
      await expect(inbox.read('../escape')).rejects.toThrow();
      expect(await inbox.delete(saved.id)).toBe(true);
      expect(await inbox.delete(saved.id)).toBe(false);
      expect(await inbox.read(saved.id)).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
