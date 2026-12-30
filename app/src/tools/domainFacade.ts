/**
 * 办公/媒体领域历史同步出口的**惰性门面**（T1）。
 *
 * 原先 `@modules/tools` 在 barrel 顶层静态 re-export `@openliri/tool-office` /
 * `@openliri/tool-media`，导致任何引用工具桶的入口都静态拖入领域实现。这里改为
 * 首次调用才同步加载领域包；静态 import 图保持干净。
 */

import {
  getToolMediaImageUrlHelperModule,
  getToolMediaModule,
  getToolOfficeModule,
} from './factories/domainToolModule';

export function getConverterEngine() {
  return getToolOfficeModule().getConverterEngine();
}

export class FileTypeDetector {
  private readonly impl: InstanceType<
    ReturnType<typeof getToolOfficeModule>['FileTypeDetector']
  >;

  constructor() {
    const Detector = getToolOfficeModule().FileTypeDetector;
    this.impl = new Detector();
  }

  detect(filePath: string, fileSize: number) {
    return this.impl.detect(filePath, fileSize);
  }

  detectWithContent(filePath: string, content: Buffer) {
    return this.impl.detectWithContent(filePath, content);
  }
}

export function getVideoTaskPersistence() {
  return getToolMediaModule().getVideoTaskPersistence();
}

export function getMediaTemplates() {
  return getToolMediaModule().getMediaTemplates();
}

/**
 * 兼容旧静态成员调用（`ImageUrlHelper.repairAll(...)`）。
 * 首次属性访问才加载 `@openliri/tool-media/ImageUrlHelper`。
 */
export const ImageUrlHelper = new Proxy(
  {} as typeof import('@openliri/tool-media/ImageUrlHelper').ImageUrlHelper,
  {
    get(_target, prop) {
      const helper = getToolMediaImageUrlHelperModule().ImageUrlHelper as unknown as Record<
        PropertyKey,
        unknown
      >;
      const value = helper[prop];
      return typeof value === 'function' ? value.bind(helper) : value;
    },
  }
);
