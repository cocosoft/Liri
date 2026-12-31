/**
 * Issue #2794：readMarkdownDetail 读取超大 Markdown 必须有体积上限。
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setUserDataDirOverride } from '@openliri/infra/environment';
import {
  MAX_MARKDOWN_DETAIL_BYTES,
  MarkdownNoteError,
  readMarkdownDetail,
} from '../../src/infrastructure/http/handlers/notebook-store';

let root: string;
let notesDir: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-size-limit-'));
  setUserDataDirOverride(root);
  notesDir = join(root, 'data', 'notebooks');
  mkdirSync(notesDir, { recursive: true });
});

afterAll(() => {
  setUserDataDirOverride(null);
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('readMarkdownDetail 体积上限', () => {
  it('超过 MAX_MARKDOWN_DETAIL_BYTES 的 Markdown 详情被拒绝（413）', async () => {
    const filePath = join(notesDir, 'oversized.md');
    writeFileSync(
      filePath,
      Buffer.alloc(MAX_MARKDOWN_DETAIL_BYTES + 1, 0x61)
    );
    let error: unknown;
    try {
      await readMarkdownDetail(filePath);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(MarkdownNoteError);
    expect((error as MarkdownNoteError).status).toBe(413);
    expect((error as Error).message).toContain('too large');
  });
});
