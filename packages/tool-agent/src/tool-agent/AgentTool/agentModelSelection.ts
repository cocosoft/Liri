/**
 * 子代理模型 Provider 选择（直调路径与 SubAgentEngine 共用）。
 *
 * 规则：
 * - 显式覆盖模型命中 Provider ⇒ 使用覆盖模型与对应 Provider；
 * - 覆盖模型**有归属映射但供应商未注册/不可用** ⇒ 返回可读失败，绝不换 Provider 后继续发送原模型名；
 * - 覆盖模型无归属映射（无法证明该 Provider 支持它） ⇒ 返回可读失败，绝不回退路由 Provider；
 * - 无覆盖模型 ⇒ 使用路由模型及其 Provider。
 */
import type { AIProvider } from '@openliri/infra/utils/aiContract';
import type { AiProviderRegistryLike } from '@openliri/infra/utils/aiContract/runtimePort';
import {
  resolveModelRoutingFailure,
  type ModelRoutingFailure,
} from '@openliri/infra/utils/aiContract/modelRoutingGuard';

export interface AgentModelSelection {
  provider?: AIProvider;
  /** 实际应发送给 provider 的模型名 */
  model?: string;
  /** 有归属映射但供应商不可用时的可读失败 */
  failure?: ModelRoutingFailure;
}

export function selectAgentModelProvider(input: {
  registry: AiProviderRegistryLike;
  /** 调用侧显式传入的模型覆盖（空/空白视为未指定） */
  modelOverride?: string;
  /** 任务路由解析出的默认模型 */
  routeModel?: string;
}): AgentModelSelection {
  const { registry, routeModel } = input;
  const modelOverride =
    typeof input.modelOverride === 'string' ? input.modelOverride.trim() : '';

  if (modelOverride) {
    const overrideProvider = registry.getByModel(modelOverride);
    if (overrideProvider) {
      return { provider: overrideProvider, model: modelOverride };
    }

    const providerType = registry.resolveModelToProviderId?.(modelOverride);
    const failure = resolveModelRoutingFailure({
      model: modelOverride,
      providerType,
      providerLabel: registry.getModelProviderLabel?.(modelOverride),
      // 这里的判据就是 getByModel 未命中；即使同名类型另有实例，也不能假设它支持该模型
      providerRegistered: false,
    });
    if (failure) return { failure };
    return {
      failure: {
        code: 'AI_CRED_1001',
        message:
          `模型「${modelOverride}」没有可用的供应商归属映射，无法安全确定应由哪个 Provider 调用` +
          '（避免把不受支持的模型名发给其它供应商）。请在「模型管理 → 模型」中登记该模型并绑定供应商后重试。',
      },
    };
  }

  const routeProvider = routeModel
    ? registry.getByModel(routeModel)
    : undefined;
  if (routeProvider) {
    return {
      provider: routeProvider,
      model: modelOverride || routeModel || undefined,
    };
  }
  return {};
}
