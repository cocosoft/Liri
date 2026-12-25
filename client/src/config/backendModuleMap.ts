/**
 * 前端内置模块 ↔ 后端模块 ID 映射（模块启停同源）。
 *
 * 后端 `app/src/modules/ModuleDefinitions.ts` 的模块粒度与前端导航的 5 个
 * 内置功能模块不同；这里只映射可对应的功能面。后端禁用任一对应模块时，
 * 前端导航面同步隐藏该功能模块（后端 `/v1/app/info` 的 `modules.disabled`）。
 */
export const FEATURE_TO_BACKEND_MODULES: Readonly<
  Record<string, readonly string[]>
> = {
  chat: ["chat"],
  media: ["media"],
  office: ["doc"],
  knowledge: ["knowledge"],
};

/** 把后端禁用模块 ID 列表映射为前端应隐藏的功能模块 ID 列表 */
export function mapBackendDisabledToFeatureModules(
  backendDisabledIds: readonly string[],
): string[] {
  const disabled = new Set(backendDisabledIds);
  return Object.entries(FEATURE_TO_BACKEND_MODULES)
    .filter(([, backendIds]) => backendIds.some((id) => disabled.has(id)))
    .map(([featureId]) => featureId);
}
