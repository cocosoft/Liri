/**
 * #529：模型管理健康诊断聚合 API（只读，复用既有判据，不修改配置）
 * GET /v1/models/diagnostics
 */
import type http from 'http';
import { handleError } from '@openliri/infra/error';
import { sendApiError } from '@modules/infrastructure';

export type ModelDiagnosticSeverity = 'error' | 'warning' | 'info';

export interface ModelDiagnosticItem {
  code: string;
  type: 'provider' | 'model' | 'route' | 'capability';
  target: string;
  severity: ModelDiagnosticSeverity;
  message: string;
  detail?: Record<string, unknown>;
}

export interface ModelDiagnosticsReport {
  generatedAt: string;
  summary: {
    total: number;
    error: number;
    warning: number;
    info: number;
  };
  items: ModelDiagnosticItem[];
}

export async function collectModelDiagnostics(): Promise<ModelDiagnosticsReport> {
  const items: ModelDiagnosticItem[] = [];
  try {
    const { getProviderManager } =
      await import('../providers/ProviderManager.js');
    const { getCredentialStore } =
      await import('../credentials/CredentialStore.js');
    const { needsCredentialRepair } =
      await import('../providers/ProviderSyncService.js');
    const { modelPricingService } =
      await import('../models/ModelPricingService.js');
    const { collectOrphanModels } = await import('../models/orphanModels.js');
    const { modelRouter } = await import('../modelRouter.js');
    const { validateTaskRoutingTargets } =
      await import('./modelRuntimeTaskHandlers.js');

    const providerManager = getProviderManager();
    await providerManager.initialize();
    await modelPricingService.initialize();
    const providers =
      (await providerManager.listProviders()) as unknown as Array<
        Record<string, unknown> & {
          id?: string;
          name?: string;
          providerType?: string;
          isActive?: boolean;
          apiKey?: string;
        }
      >;
    const credentialStore = getCredentialStore();

    for (const provider of providers) {
      const id = String(provider.id ?? '');
      if (provider.isActive === false) {
        items.push({
          code: 'provider-inactive',
          type: 'provider',
          target: id || String(provider.name ?? ''),
          severity: 'warning',
          message: `供应商「${String(provider.name ?? id)}」未激活`,
          detail: { providerType: provider.providerType },
        });
      }
      if (
        needsCredentialRepair(
          provider as { apiKey?: string },
          credentialStore.has(id)
        )
      ) {
        items.push({
          code: 'provider-credential-missing',
          type: 'provider',
          target: id || String(provider.name ?? ''),
          severity: 'error',
          message: `供应商「${String(provider.name ?? id)}」凭据缺失，需要重新填写 API Key`,
          detail: { providerType: provider.providerType },
        });
      }
    }

    const providerIds = new Set(providers.map((p) => p.id));
    const models = await modelPricingService.getAllPricing();
    for (const model of models) {
      if (model.enabled === false) {
        items.push({
          code: 'model-disabled',
          type: 'model',
          target: model.id || model.modelId,
          severity: 'info',
          message: `模型「${model.displayName || model.modelId}」已禁用`,
          detail: { modelId: model.modelId },
        });
      }
      const providerId = model.providerId;
      if (providerId && !providerIds.has(providerId)) {
        const providerByType = providers.find(
          (p) => p.providerType === providerId
        );
        if (!providerByType) {
          items.push({
            code: 'model-provider-missing',
            type: 'model',
            target: model.id || model.modelId,
            severity: 'error',
            message: `模型「${model.displayName || model.modelId}」绑定的供应商「${providerId}」不存在`,
            detail: { modelId: model.modelId, providerId },
          });
        }
      }
    }

    const orphans = await collectOrphanModels();
    for (const orphan of orphans) {
      if (
        items.some(
          (i) =>
            i.code === 'model-provider-missing' &&
            i.target === (orphan.id || orphan.modelId)
        )
      ) {
        continue;
      }
      items.push({
        code: 'model-orphan',
        type: 'model',
        target: orphan.id || orphan.modelId,
        severity: 'warning',
        message: `模型「${orphan.displayName || orphan.modelId}」的供应商已不存在（孤儿模型）`,
        detail: { modelId: orphan.modelId, providerId: orphan.providerId },
      });
    }

    const tasks = modelRouter.getTasks() as Record<string, string>;
    const routingProblems = await validateTaskRoutingTargets(tasks);
    for (const problem of routingProblems) {
      items.push({
        code: 'route-task-invalid',
        type: 'route',
        target: problem,
        severity: 'error',
        message: problem,
      });
    }
    for (const [task, fallback] of Object.entries(modelRouter.getFallbacks())) {
      const fallbackProblems = await validateTaskRoutingTargets({
        [`${task}.fallback`]: fallback,
      });
      for (const problem of fallbackProblems) {
        items.push({
          code: 'route-fallback-invalid',
          type: 'route',
          target: `${task}.fallback`,
          severity: 'warning',
          message: problem,
        });
      }
    }
    const phaseMapping = modelRouter.getPhaseMapping();
    for (const [phase, modelId] of Object.entries(phaseMapping)) {
      if (!modelId) continue;
      const phaseProblems = await validateTaskRoutingTargets({
        [`phase:${phase}`]: modelId,
      });
      for (const problem of phaseProblems) {
        items.push({
          code: 'route-phase-invalid',
          type: 'route',
          target: `phase:${phase}`,
          severity: 'warning',
          message: problem,
        });
      }
    }
  } catch (err) {
    items.push({
      code: 'diagnostics-partial',
      type: 'capability',
      target: 'diagnostics',
      severity: 'warning',
      message: `部分诊断项收集失败：${err instanceof Error ? err.message : String(err)}`,
    });
  }

  const summary = {
    total: items.length,
    error: items.filter((i) => i.severity === 'error').length,
    warning: items.filter((i) => i.severity === 'warning').length,
    info: items.filter((i) => i.severity === 'info').length,
  };
  return {
    generatedAt: new Date().toISOString(),
    summary,
    items: items.sort((a, b) => a.severity.localeCompare(b.severity)),
  };
}

export async function handleGetModelDiagnostics(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const report = await collectModelDiagnostics();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(report));
  } catch (err) {
    await handleError(err, {
      module: 'ai:modelManagement',
      action: 'modelDiagnostics',
    });
    sendApiError(res, {
      status: 500,
      code: 'internal_error',
      message: '模型健康诊断失败',
    });
  }
}
