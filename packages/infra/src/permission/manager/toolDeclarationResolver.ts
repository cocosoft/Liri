/**
 * toolDeclarationResolver — 权限层按**工具名**读取工具声明的最小端口（S6，2026-11-28）
 *
 * 背景：`default` 档的「未自证隔离的高危工具 ⇒ ask」需要读取工具的风险声明与
 * `sandboxCoversAsk` 自证。执行入口通常直接传 `Tool` 对象；但**模拟**
 *（`POST /v1/permissions/rules/simulate`）以及只拿到工具名的调用方只有字符串。
 *
 * 分层约束：`permission`（infra）不得反向依赖 `tools/`（R00-001）⇒ 这里只留**注入点**，
 * 由 app 侧工具注册表在创建时注入 `name → Tool` 解析器（实现唯一、无第二份清单）。
 *
 * 未注入 / 解析失败 ⇒ 返回 `undefined`，调用方按「无法读取声明」处理（不做该判定）。
 */
import type { ToolRiskClass } from '@openliri/infra/utils/toolContract/Tool';

/** 权限层需要的最小工具声明形状（结构性，不依赖完整 `Tool` 接口） */
export interface PermissionToolDeclaration {
  name: string;
  riskClass?: ToolRiskClass;
  riskClassFor?(input: Record<string, unknown>): ToolRiskClass | undefined;
  getRiskClass?(input?: Record<string, unknown>): ToolRiskClass;
  sandboxCoversAsk?(input: Record<string, unknown>): boolean;
  /**
   * 2026-12-13：实例声明「破坏性」（删除类）。权限层按**高风险**询问，
   * 不随 `default` 档「无规则即放行」放行（与运行期登记的 `destructive` 同口径）。
   */
  isDestructive?(input?: Record<string, unknown>): boolean;
}

type ToolDeclarationResolver = (
  name: string
) => PermissionToolDeclaration | undefined;

let _resolver: ToolDeclarationResolver | null = null;

/** 注入解析器（app 组合根 / 工具注册表调用；重复调用以后者为准） */
export function setPermissionToolResolver(
  resolver: ToolDeclarationResolver
): void {
  _resolver = resolver;
}

/** 按工具名读取声明（未注入 / 抛错 / 不存在 ⇒ `undefined`，不猜） */
export function resolvePermissionToolDeclaration(
  name: string
): PermissionToolDeclaration | undefined {
  if (!_resolver) return undefined;
  try {
    return _resolver(name);
  } catch {
    // @ignore-catch — 解析失败按"读不到声明"处理（fail-closed 方向：不做豁免）
    return undefined;
  }
}
