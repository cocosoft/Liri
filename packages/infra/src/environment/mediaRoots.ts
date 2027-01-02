// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 媒体根目录**单一事实源**（U-20 / B5-2-69，2026-10-17）。
 *
 * 此前 `image-handlers.ts`（infrastructure）与 `ImageDisplayTool.ts`（tools）各自定义
 * `IMAGES_ROOT` / `MEDIA_IMAGES_ROOT` / `ATTACHMENTS_ROOT` 三份同名同值常量 ⇒
 * `lint:consts` 报 3 组同名常量重复。三者均由 `core/paths` 的目录解析器派生，
 * 下沉到 core 后两侧共同引用（零行为变化：解析时机与拼接规则逐字保留）。
 */
import { join } from 'node:path';
import {
  resolveAttachmentsDir,
  resolveMediaDir,
  resolveOutputImagesDir,
  resolveOutputDir,
  resolveTempDir,
} from './paths';

/** 图片输出根目录（上传落盘）；运行期解析以跟随数据目录切换 */
export function resolveImagesRoot(
  env: NodeJS.ProcessEnv = process.env
): string {
  return resolveOutputImagesDir(env);
}

/** 图片媒体根目录（AI 生成持久化）；运行期解析以跟随数据目录切换 */
export function resolveMediaImagesRoot(
  env: NodeJS.ProcessEnv = process.env
): string {
  return join(resolveMediaDir(env), 'images');
}

/** 静态服务/展示允许的全部图片根目录（运行期解析） */
export function resolveImageRoots(
  env: NodeJS.ProcessEnv = process.env
): string[] {
  return [
    resolveImagesRoot(env),
    resolveMediaImagesRoot(env),
    resolveAttachmentsDir(env),
  ];
}

/**
 * 受管媒体工具的允许目录（唯一事实源，B19 P1-D 2026-12-15）。
 *
 * 同时被 `MediaPathGuard.resolveSafePath`（执行期校验）与
 * `ToolExecutionService._workspaceRootsHint`（审批提示）使用，保证两处"允许根"同源，
 * 不再出现审批卡宣称"会话工作区根可删"而执行期只认受管目录的矛盾。
 *
 * 2026-12-19（真机 session_mxtbndkb055f60ad73）：加入 `temp`（`~/.pyapp/temp`）——
 * 页面渲染图落 `temp/pdf-pages/...`，媒体变换输出（如 `media_image_crop` 裁页）需要
 * 写回同目录；也与 bash 沙箱可写落点（output/downloads/temp/attachments）保持一致。
 */
export function resolveManagedMediaAllowedDirs(): string[] {
  return [
    resolveMediaDir(),
    resolveOutputDir(),
    resolveAttachmentsDir(),
    resolveTempDir(),
  ];
}
