/**
 * 模型路由 → 可用 Provider 的统一解析（后台 AI 链路共用）。
 *
 * 背景（session_mydnpwea4a1c326f5a）：DB 任务分工把 `scheduled` / `quick` / `summary`
 * 路由到 SiliconFlow 的模型，但该供应商凭据缺失被排除注册；调用方拿到模型名后
 * `getByModel(model)` 返回 undefined，于是 Cron / 记忆整合 / 人格分析等后台链路整体降级，
 * 尽管默认模型（DeepSeek）的 Provider 明明可用。
 *
 * 口径（不违反“DB 唯一事实来源”）：
 *   1. 先按首选 task 经 ModelRouter 解析模型，并用 `getByModel` 找对应 Provider；
 *   2. 首选 Provider 不可用 ⇒ 解析 `default` task 的模型及 Provider（仍是 DB 路由）；
 *   3. 仍不可用时，调用方按 `allowProviderWithoutModel` 决定是否接受默认 Provider
 *      （此时 model 为空，由 Provider 使用自身配置的默认模型）。
 * 每次回退都记录 warn，不静默换模型。
 */
type WarnSink = (message: string, meta: Record<string, unknown>) => void;

export interface AiModelResolverPort {
  resolveAsync(task: string): Promise<string | null | undefined>;
}

export interface AiProviderLookupPort<TProvider = unknown> {
  getByModel(model: string): TProvider | null | undefined;
  getDefaultProvider?(): TProvider;
}

export interface UsableAiTarget<TProvider = unknown> {
  model: string | null;
  provider: TProvider | null;
  preferredModel: string | null;
  usedFallback: boolean;
}

async function resolveModel(
  router: AiModelResolverPort | null,
  task: string,
  onWarn: WarnSink | undefined
): Promise<string | null> {
  if (!router) return null;
  try {
    return (await router.resolveAsync(task)) || null;
  } catch (err) {
    // @ignore-catch — 已通过 onWarn 上报并返回 null，由调用方回退默认路由
    onWarn?.('AI 模型路由解析失败', {
      task,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export async function resolveUsableAiTarget<TProvider = unknown>(input: {
  router: AiModelResolverPort | null;
  registry: AiProviderLookupPort<TProvider> | null;
  preferredTask: string;
  fallbackTask?: string;
  /** 默认 true：路由与默认模型都不可用时，允许使用默认 Provider（model=null） */
  allowProviderWithoutModel?: boolean;
  /** 可选日志出口（由调用方注入，避免 infra utils 反向依赖 monitoring） */
  onWarn?: WarnSink;
}): Promise<UsableAiTarget<TProvider>> {
  const { router, registry, preferredTask } = input;
  const preferredModel = await resolveModel(
    router,
    preferredTask,
    input.onWarn
  );
  if (preferredModel && registry) {
    const provider = registry.getByModel(preferredModel) ?? null;
    if (provider) {
      return {
        model: preferredModel,
        provider,
        preferredModel,
        usedFallback: false,
      };
    }
  }

  const fallbackTask = input.fallbackTask ?? 'default';
  if (fallbackTask !== preferredTask && registry) {
    const fallbackModel = await resolveModel(
      router,
      fallbackTask,
      input.onWarn
    );
    if (fallbackModel) {
      const fallbackProvider = registry.getByModel(fallbackModel) ?? null;
      if (fallbackProvider) {
        input.onWarn?.('AI 路由：首选模型的 Provider 不可用，已回退默认模型', {
          preferredTask,
          preferredModel,
          fallbackTask,
          fallbackModel,
        });
        return {
          model: fallbackModel,
          provider: fallbackProvider,
          preferredModel,
          usedFallback: true,
        };
      }
    }
  }

  if (
    input.allowProviderWithoutModel !== false &&
    registry?.getDefaultProvider
  ) {
    try {
      const provider = registry.getDefaultProvider();
      if (provider) {
        input.onWarn?.('AI 路由：模型 Provider 不可用，已回退默认 Provider', {
          preferredTask,
          preferredModel,
        });
        return {
          model: null,
          provider,
          preferredModel,
          usedFallback: true,
        };
      }
    } catch (err) {
      // @ignore-catch — 默认 Provider 不可用经 onWarn 上报，最终按无可用目标返回
      input.onWarn?.('AI 路由：默认 Provider 不可用', {
        preferredTask,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    model: null,
    provider: null,
    preferredModel,
    usedFallback: false,
  };
}
