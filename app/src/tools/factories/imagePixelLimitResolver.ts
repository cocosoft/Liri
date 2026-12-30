/**
 * 生图模型像素上限（`model_registry.max_pixels`）的**应用层注入**。
 *
 * `@openliri/tool-media` 属于 packages 层，不得反向依赖 `app/src`
 * （`lint:package-independence`）⇒ 由应用层把读取器注入到工具静态钩子上。
 * 读取失败/未配置时返回 `null`，工具据此跳过预检（不臆造上限）。
 */
import { UUID_RE } from '@openliri/kernel';
import { getToolMediaModule } from './domainToolModule';

interface MaxPixelsResolverHost {
  setMaxPixelsResolver(
    resolver: (modelRef?: string) => Promise<{
      maxPixels: number;
      label: string;
    } | null>
  ): void;
}

/**
 * 为给定 `ImageGenerateTool` 构造器安装 maxPixels 读取器。
 *
 * T2/T4：按子域加载时只传入已加载的类，避免为安装 resolver 再拉取整个
 * `@openliri/tool-media` barrel。
 */
export function installImagePixelLimitResolverFor(
  target: MaxPixelsResolverHost
): void {
  target.setMaxPixelsResolver(async (modelRef) => {
    if (!modelRef) return null;
    const { modelPricingService } =
      await import('@modules/ai/models/ModelPricingService.js');
    await modelPricingService.initialize();
    const record = UUID_RE.test(modelRef)
      ? await modelPricingService.getPricingById(modelRef)
      : await modelPricingService.getPricing(modelRef);
    if (!record) return null;
    return {
      maxPixels: record.maxPixels,
      label: record.displayName || record.modelId,
    };
  });
}

export function installImagePixelLimitResolver(): void {
  installImagePixelLimitResolverFor(getToolMediaModule().ImageGenerateTool);
}
