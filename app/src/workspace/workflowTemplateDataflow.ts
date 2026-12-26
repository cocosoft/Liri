/**
 * 模板步骤参数数据流解析（兼容导出）
 *
 * 实现已迁入 `@openliri/workflow`（`packages/workflow/src/workflow/dataflow.ts`），
 * 供 seam 调度器与模板 Provider 共用同一套 `$ref` 解析（CS01 单一实现）。
 */
export {
  resolveStepOutputRef,
  resolveTemplateStepParams,
} from '@openliri/workflow';
