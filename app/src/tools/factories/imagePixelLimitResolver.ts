/**
 * 生图模型像素上限（`model_registry.max_pixels`）的**应用层注入**。
 *
 * `@openliri/tool-media` 属于 packages 层，不得反向依赖 `app/src`
 * （`lint:package-independence`）⇒ 由应用层把读取器注入到工具静态钩子上。
 * 读取失败/未配置时返回 `null`，工具据此跳过预检（不臆造上限）。
 */
import { UUID_RE } from '@openliri/kernel';
import { getToolMediaModule } from './domainToolModule';

export function installImagePixelLimitResolver(): void {
  getToolMediaModule().ImageGenerateTool.setMaxPixelsResolver(async (modelRef) => {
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
