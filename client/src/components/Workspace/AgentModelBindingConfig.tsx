/**
 * Agent-Model 绑定配置
 *
 * 2026-12-03（Agent 治理 P1）：原实现读写工作空间 `agentModelBindings`，但全仓无模型解析
 * 消费者（配置了不生效）。现改为直接编辑 `agent_roles.model` ——
 * `AgentDescriptorResolver` 在 `subagent_type` 解析时真实读取该字段。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { httpLegacy as http } from "../../services/httpClient";
import { modelService, type ModelInfo } from "../../services/modelService";
import { handleClientError } from "../../utils/handleError";

interface AgentRoleRow {
  agentId: string;
  name: string;
  model?: string;
}

interface AgentModelBindingConfigProps {
  isDark: boolean;
}

function AgentModelBindingConfig({ isDark }: AgentModelBindingConfigProps) {
  const { t } = useTranslation();
  const [roles, setRoles] = useState<AgentRoleRow[]>([]);
  const [models, setModels] = useState<ModelInfo[]>([]);
  /** 已成功落库的模型快照：保存失败时回滚 UI（issue #233） */
  const savedModelsRef = useRef<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [savingIds, setSavingIds] = useState<string[]>([]);
  const savingIdsRef = useRef<Set<string>>(new Set());
  const [message, setMessage] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [rolesResult, modelsResult] = await Promise.allSettled([
        http.get<AgentRoleRow[]>("/v1/agent-roles"),
        modelService.list(),
      ]);
      let loadError: string | null = null;

      if (rolesResult.status === "fulfilled") {
        const roleRows = rolesResult.value ?? [];
        setRoles(roleRows);
        savedModelsRef.current = Object.fromEntries(
          roleRows.map((role) => [role.agentId, role.model ?? ""]),
        );
      } else {
        handleClientError(rolesResult.reason, {
          module: "components:agentModelBinding",
          action: "loadRoles",
        });
        loadError =
          rolesResult.reason instanceof Error
            ? rolesResult.reason.message
            : String(rolesResult.reason);
      }

      if (modelsResult.status === "fulfilled") {
        setModels(
          (modelsResult.value ?? []).filter(
            (m) => m.type === "chat" && m.enabled !== false,
          ),
        );
      } else {
        handleClientError(modelsResult.reason, {
          module: "components:agentModelBinding",
          action: "loadModels",
        });
        setModels([]);
        const modelsError =
          modelsResult.reason instanceof Error
            ? modelsResult.reason.message
            : String(modelsResult.reason);
        loadError = loadError ? `${loadError}; ${modelsError}` : modelsError;
      }

      setMessage(loadError ? { type: "error", text: loadError } : null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const updateLocal = (agentId: string, model: string) => {
    setRoles((prev) =>
      prev.map((r) => (r.agentId === agentId ? { ...r, model } : r)),
    );
  };

  const save = async (role: AgentRoleRow) => {
    if (savingIdsRef.current.has(role.agentId)) return;
    savingIdsRef.current.add(role.agentId);
    setSavingIds((prev) =>
      prev.includes(role.agentId) ? prev : [...prev, role.agentId],
    );
    setMessage(null);
    const targetModel = role.model ?? "";
    const previousModel = savedModelsRef.current[role.agentId] ?? "";
    try {
      await http.put(`/v1/agent-roles/${encodeURIComponent(role.agentId)}`, {
        model: targetModel,
      });
      savedModelsRef.current[role.agentId] = targetModel;
      setMessage({ type: "success", text: t("workspace.saveSuccess") });
    } catch (e) {
      updateLocal(role.agentId, previousModel);
      handleClientError(e, {
        module: "components:agentModelBinding",
        action: "save",
      });
      setMessage({
        type: "error",
        text: e instanceof Error ? e.message : String(e),
      });
    } finally {
      savingIdsRef.current.delete(role.agentId);
      setSavingIds((prev) => prev.filter((id) => id !== role.agentId));
    }
  };

  if (loading) {
    return (
      <div
        className={`p-4 text-center ${isDark ? "text-gray-400" : "text-gray-500"}`}
      >
        {t("common.loading")}
      </div>
    );
  }

  return (
    <div className={`p-4 ${isDark ? "text-gray-200" : "text-gray-800"}`}>
      <div className="mb-4">
        <h3 className="text-lg font-semibold">
          {t("workspace.agentModelBindingTitle")}
        </h3>
        <p className="text-sm text-gray-500 mt-1">{t("council.modelHint")}</p>
      </div>

      {message && (
        <div
          className={`mb-3 p-2 rounded text-sm ${
            message.type === "success"
              ? "bg-green-50 text-green-700 dark:bg-green-900/30 dark:text-green-400"
              : "bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-400"
          }`}
        >
          {message.text}
        </div>
      )}

      {roles.length === 0 ? (
        <div className="text-sm text-gray-500">{t("agent.noAgents")}</div>
      ) : (
        <div className="space-y-3">
          {roles.map((role) => (
            <div
              key={role.agentId}
              className={`flex items-center gap-3 p-3 rounded-lg border ${
                isDark
                  ? "border-gray-700 bg-gray-800/40"
                  : "border-gray-200 bg-gray-50"
              }`}
            >
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium truncate">{role.name}</div>
                <div className="text-xs text-gray-500 truncate">
                  {role.agentId}
                </div>
              </div>
              <select
                value={role.model ?? ""}
                onChange={(e) => {
                  updateLocal(role.agentId, e.target.value);
                  setMessage(null);
                }}
                disabled={savingIds.includes(role.agentId)}
                className={`px-2 py-1.5 text-sm rounded border ${
                  isDark
                    ? "bg-gray-800 border-gray-600 text-gray-100"
                    : "bg-white border-gray-300 text-gray-900"
                }`}
              >
                <option value="">{t("council.modelInherit")}</option>
                {role.model &&
                  !models.some((m) => m.modelId === role.model) && (
                    <option value={role.model}>
                      {t("council.modelUnavailable", { model: role.model })}
                    </option>
                  )}
                {models.map((m) => (
                  <option key={m.id} value={m.modelId}>
                    {m.name}
                  </option>
                ))}
              </select>
              <button
                onClick={() => void save(role)}
                disabled={savingIds.includes(role.agentId)}
                className="px-3 py-1.5 text-sm bg-blue-500 text-white rounded hover:bg-blue-600 disabled:opacity-50"
              >
                {savingIds.includes(role.agentId)
                  ? t("workspace.savingNow")
                  : t("common.save")}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default AgentModelBindingConfig;
