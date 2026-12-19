// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 图像输入路径守卫（`chat/services/imagePathGuard.ts`）回归。
 *
 * P1-2（2026-11-28，真机 `session_mwz477wj251057474e`）：模型用 `file_write` 把 SVG 写进
 * **会话工作区**（写入已被工作区授权放行），随后 `image convert` 以
 * `not in known image paths` 拒绝 —— 只能继续用 bash 找渲染器（38 次调用 / 15 次失败 / 熔断）。
 * 现口径：工作区内的绝对路径直接放行；工作区外未登记路径仍拒绝。
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'path';
import { tmpdir } from 'os';

import { guardImageInputPath } from '../../src/chat/services/imagePathGuard';
import type { ImagePathGuardDeps } from '../../src/chat/services/imagePathGuard';

const WS = join(tmpdir(), 'liri-image-guard-ws');
const INSIDE = join(WS, 'output', 'pelican-bicycle.svg');
const OUTSIDE = join(tmpdir(), 'liri-image-guard-other', 'unknown.png');
const KNOWN = join(tmpdir(), 'liri-image-guard-media', 'uploaded.png');
// 2026-12-07：受管媒体目录内的既有文件（应用自有产物）应可被图像工具读取
const MEDIA_ROOT = mkdtempSync(join(tmpdir(), 'liri-media-images-'));
const MEDIA_EXISTING = join(MEDIA_ROOT, 'f_generated_1.png');
const MEDIA_MISSING = join(MEDIA_ROOT, 'f_generated_missing.png');
writeFileSync(MEDIA_EXISTING, 'png');

afterAll(() => {
  try {
    rmSync(MEDIA_ROOT, { recursive: true, force: true });
  } catch {
    // @ignore-catch — 临时目录清理失败不影响断言
  }
});

function makeDeps(over: Partial<ImagePathGuardDeps> = {}): ImagePathGuardDeps {
  return {
    imageContextService: {
      getImageContext: () => undefined,
      // 非空 ⇒ 走"已知集合"判定（空集合是恒放行的短路分支）
      getKnownImagePaths: () => [KNOWN],
      findClosestPath: () => null,
    },
    getSession: () => undefined,
    ...over,
  };
}

function call(inputPath: string, deps: ImagePathGuardDeps) {
  return guardImageInputPath({
    toolCall: { id: 'tc-1', name: 'image', sessionId: 'sess-guard' },
    args: { action: 'convert', inputPath },
    deps,
  });
}

describe('guardImageInputPath · P1-2 工作区内图件放行', () => {
  it('工作区内绝对路径 ⇒ 放行（不修正、不拒绝）', async () => {
    const outcome = await call(
      INSIDE,
      makeDeps({ getSessionWorkspacePath: () => WS })
    );
    expect(outcome.result).toBeNull();
    expect(outcome.patchedArgs).toBeUndefined();
  });

  it('未注入工作区解析 ⇒ 保持旧行为（工作区路径仍按已知集合拒绝）', async () => {
    const outcome = await call(INSIDE, makeDeps());
    expect(outcome.result).not.toBeNull();
    expect(outcome.result?.failureKind).toBe('tool_error');
    expect(String(outcome.result?.error ?? '')).toContain(
      'not in known image paths'
    );
  });

  it('工作区外且无最接近匹配 ⇒ 仍拒绝（不放宽越界面）', async () => {
    const outcome = await call(
      OUTSIDE,
      makeDeps({ getSessionWorkspacePath: () => WS })
    );
    expect(outcome.result).not.toBeNull();
    expect(outcome.result?.toolName).toBe('image');
    expect(outcome.result?.failureKind).toBe('tool_error');
  });

  it('相对路径不触发工作区放行（同一 worktree 内的相对路径仍走已知集合）', async () => {
    const outcome = await call(
      join('output', 'pelican-bicycle.svg'),
      makeDeps({ getSessionWorkspacePath: () => WS })
    );
    expect(outcome.result).not.toBeNull();
    expect(outcome.result?.failureKind).toBe('tool_error');
  });

  it('非图像工具 ⇒ 守卫不介入（零行为变更）', async () => {
    const outcome = await guardImageInputPath({
      toolCall: { id: 'tc-2', name: 'file_read', sessionId: 'sess-guard' },
      args: { inputPath: OUTSIDE },
      deps: makeDeps({ getSessionWorkspacePath: () => WS }),
    });
    expect(outcome.result).toBeNull();
  });
});

describe('guardImageInputPath · 受管媒体目录内的既有文件', () => {
  it('media/images 下真实存在的应用生成图 ⇒ 放行（真机 image_analysis 被自拒）', async () => {
    const outcome = await call(
      MEDIA_EXISTING,
      makeDeps({ mediaImagesRoot: MEDIA_ROOT })
    );
    expect(outcome.result).toBeNull();
    expect(outcome.patchedArgs).toBeUndefined();
  });

  it('media/images 下但文件不存在 ⇒ 仍拒绝（不凭路径前缀放行）', async () => {
    const outcome = await call(
      MEDIA_MISSING,
      makeDeps({ mediaImagesRoot: MEDIA_ROOT })
    );
    expect(outcome.result).not.toBeNull();
    expect(outcome.result?.failureKind).toBe('tool_error');
  });

  it('受管媒体目录之外且未登记 ⇒ 仍拒绝（不放宽越界面）', async () => {
    const outcome = await call(
      OUTSIDE,
      makeDeps({ mediaImagesRoot: MEDIA_ROOT })
    );
    expect(outcome.result).not.toBeNull();
  });
});

describe('guardImageInputPath · 临时目录下的图片产物（T-08）', () => {
  const TEMP_ROOT = mkdtempSync(join(tmpdir(), 'liri-image-guard-temp-'));
  const TEMP_IMAGE = join(TEMP_ROOT, 'extracted', 'image6.png');
  const TEMP_TEXT = join(TEMP_ROOT, 'note.txt');
  const TEMP_MISSING = join(TEMP_ROOT, 'missing.png');
  writeFileSync(join(TEMP_ROOT, 'note.txt'), 'x');
  mkdirSync(join(TEMP_ROOT, 'extracted'), { recursive: true });
  writeFileSync(TEMP_IMAGE, 'png');

  afterAll(() => {
    try {
      rmSync(TEMP_ROOT, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  });

  it('临时目录下真实存在的图片 ⇒ 放行', async () => {
    const outcome = await call(TEMP_IMAGE, makeDeps({ tempDir: TEMP_ROOT }));
    expect(outcome.result).toBeNull();
  });

  it('非图片扩展名 / 不存在文件 ⇒ 仍拒绝', async () => {
    const textOutcome = await call(TEMP_TEXT, makeDeps({ tempDir: TEMP_ROOT }));
    expect(textOutcome.result).not.toBeNull();
    const missingOutcome = await call(
      TEMP_MISSING,
      makeDeps({ tempDir: TEMP_ROOT })
    );
    expect(missingOutcome.result).not.toBeNull();
  });
});

describe('guardImageInputPath · 任意路径下真实存在的图片（2026-12-19，参考 DSH fs 读模型）', () => {
  const ANY_ROOT = mkdtempSync(join(tmpdir(), 'liri-image-guard-any-'));
  const ANY_IMAGE = join(ANY_ROOT, 'user-photo.png');
  writeFileSync(ANY_IMAGE, 'png');

  afterAll(() => {
    try {
      rmSync(ANY_ROOT, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  });

  it('已知集合之外、真实存在的常规图片 ⇒ 放行（与 file_read 读权限一致）', async () => {
    const outcome = await call(ANY_IMAGE, makeDeps());
    expect(outcome.result).toBeNull();
    expect(outcome.patchedArgs).toBeUndefined();
  });
});

describe('guardImageInputPath · 受管附件 / 输出目录图片（2026-12-18 真机回归）', () => {
  const ATT_ROOT = mkdtempSync(join(tmpdir(), 'liri-image-guard-att-'));
  const ATT_IMAGE = join(ATT_ROOT, 'page_01_probe.jpg');
  const ATT_MISSING = join(ATT_ROOT, 'missing.jpg');
  const OUT_ROOT = mkdtempSync(join(tmpdir(), 'liri-image-guard-out-'));
  const OUT_IMAGE = join(OUT_ROOT, 'probe_page_01.jpg');
  const OUT_TEXT = join(OUT_ROOT, 'note.txt');
  writeFileSync(ATT_IMAGE, 'jpg');
  writeFileSync(OUT_IMAGE, 'jpg');
  writeFileSync(OUT_TEXT, 'x');

  afterAll(() => {
    try {
      rmSync(ATT_ROOT, { recursive: true, force: true });
      rmSync(OUT_ROOT, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  });

  it('attachments 下模型复制的既有图片 ⇒ 放行（与 file_read 下一步提示一致）', async () => {
    const outcome = await call(
      ATT_IMAGE,
      makeDeps({ attachmentsDir: ATT_ROOT })
    );
    expect(outcome.result).toBeNull();
    expect(outcome.patchedArgs).toBeUndefined();
  });

  it('output 下模型写出的既有图片 ⇒ 放行', async () => {
    const outcome = await call(OUT_IMAGE, makeDeps({ outputDir: OUT_ROOT }));
    expect(outcome.result).toBeNull();
  });

  it('附件/输出目录下不存在或非图片 ⇒ 仍拒绝', async () => {
    const missing = await call(
      ATT_MISSING,
      makeDeps({ attachmentsDir: ATT_ROOT })
    );
    expect(missing.result).not.toBeNull();
    const text = await call(OUT_TEXT, makeDeps({ outputDir: OUT_ROOT }));
    expect(text.result).not.toBeNull();
  });
});
