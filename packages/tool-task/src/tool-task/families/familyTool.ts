/**
 * familyTool — P1-1 起实现下沉 `@openliri/tool-base`（打破 tool-agent ⇄ tool-task 包级环）；
 * 原路径保留转发以兼容既有消费者（tool-task 内部 families 与 tool-workspace）。
 */
export { FamilyTool, mergeFamilyOutput } from '@openliri/tool-base';
export type {
  FamilyDiscriminator,
  FamilyMember,
  FamilyToolOptions,
} from '@openliri/tool-base';
