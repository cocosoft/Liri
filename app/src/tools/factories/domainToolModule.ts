/**
 * 领域工具包的**惰性同步加载器**（T1 静态边界拆分）。
 *
 * 为什么需要 `createRequire`：
 * - `builtinToolRegistry` / `tools` barrel 必须保持同步 API（大量生成器与测试按同步方式
 *   实例化全量工具），但默认 core 入口的静态 import 图不得含 `@openliri/tool-office` /
 *   `@openliri/tool-media` / `@openliri/office`；
 * - 运行时实际按能力包加载由 `CapabilityPackRegistry` 走动态 `import()`；
 *   本模块仅服务“全量声明面”生成器/测试与历史同步 facade，不在 core 启动时求值。
 *
 * 包名用数组拼接，避免打包器从函数体里的字面量重新把领域包纳入 core bundle。
 */

import { createRequire } from 'node:module';

import type * as ToolOfficeModule from '@openliri/tool-office';
import type * as ToolMediaModule from '@openliri/tool-media';
import type * as OfficeDocLifecycleModule from '@openliri/office/doc/DocLifecycleService';
import type * as ToolMediaImageUrlHelperModule from '@openliri/tool-media/ImageUrlHelper';

type ToolOfficeApi = typeof ToolOfficeModule;
type ToolMediaApi = typeof ToolMediaModule;
type OfficeDocLifecycleApi = typeof OfficeDocLifecycleModule;
type ToolMediaImageUrlHelperApi = typeof ToolMediaImageUrlHelperModule;

const require = createRequire(import.meta.url);

const TOOL_OFFICE_SPECIFIER = ['@openliri', 'tool-office'].join('/');
const TOOL_MEDIA_SPECIFIER = ['@openliri', 'tool-media'].join('/');
const OFFICE_DOC_LIFECYCLE_SPECIFIER = [
  '@openliri',
  'office/doc/DocLifecycleService',
].join('/');
const TOOL_MEDIA_IMAGE_URL_HELPER_SPECIFIER = [
  '@openliri',
  'tool-media/ImageUrlHelper',
].join('/');

let toolOfficeModule: ToolOfficeApi | null = null;
let toolMediaModule: ToolMediaApi | null = null;
let officeDocLifecycleModule: OfficeDocLifecycleApi | null = null;
let toolMediaImageUrlHelperModule: ToolMediaImageUrlHelperApi | null = null;

export function getToolOfficeModule(): ToolOfficeApi {
  toolOfficeModule ??= require(TOOL_OFFICE_SPECIFIER) as ToolOfficeApi;
  return toolOfficeModule;
}

export function getToolMediaModule(): ToolMediaApi {
  toolMediaModule ??= require(TOOL_MEDIA_SPECIFIER) as ToolMediaApi;
  return toolMediaModule;
}

export function getOfficeDocLifecycleModule(): OfficeDocLifecycleApi {
  officeDocLifecycleModule ??= require(
    OFFICE_DOC_LIFECYCLE_SPECIFIER
  ) as OfficeDocLifecycleApi;
  return officeDocLifecycleModule;
}

export function getToolMediaImageUrlHelperModule(): ToolMediaImageUrlHelperApi {
  toolMediaImageUrlHelperModule ??= require(
    TOOL_MEDIA_IMAGE_URL_HELPER_SPECIFIER
  ) as ToolMediaImageUrlHelperApi;
  return toolMediaImageUrlHelperModule;
}

/** 仅供测试：清空同步加载缓存（不改变题目包状态） */
export function resetDomainToolModuleCacheForTest(): void {
  toolOfficeModule = null;
  toolMediaModule = null;
  officeDocLifecycleModule = null;
  toolMediaImageUrlHelperModule = null;
}
