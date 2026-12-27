/**
 * Agent 高级管理（`/agent/advanced`）
 *
 * 2026-12-03（Agent 治理 P1）：四个 tab 全部接真实数据源/运行时：
 * - 策略选择：`/v1/agents/catalog` 的 Agent 目录；选择写入 `agent.defaultStrategy`，
 *   由 `executeAgentTask` 在未显式指定 subagentType 时使用。
 * - Swarm 编排：目录 + `/v1/agents/control` 活跃投影 + `AgentRuntimePanel` 最近运行。
 * - 身份配置：直接编辑 `SOUL.md`（`/v1/soul`），该内容已由系统提示段落消费。
 * - 模型绑定：直接编辑 `agent_roles.model`（`/v1/agent-roles`），解析链已消费。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useConfigStore } from "../../stores/configStore";
import { httpLegacy as http } from "../../services/httpClient";
import { handleClientError } from "../../utils/handleError";
import AgentStrategySelector from "../Agent/AgentStrategySelector";
import AgentSwarmView from "../Agent/AgentSwarmView";
import AgentIdentityConfig from "../Agent/AgentIdentityConfig";
import AgentModelBindingConfig from "../Workspace/AgentModelBindingConfig";
import { AgentRuntimePanel } from "./agent-runtime/AgentRuntimePanel";
import {
  buildStrategyOptions,
  type AgentCatalogEntry,
} from "./agentAdvanced/agentAdvancedSelectors";

type AgentTab = "strategy" | "swarm" | "identity" | "bindings";

interface ActiveAgent {
  id: string;
  type: string;
  status: string;
  roleAgentId?: string;
}

interface CatalogResponse {
  entries: AgentCatalogEntry[];
  defaultStrategy: string | null;
}

function AgentAdvancedPage() {
  const { t } = useTranslation();
  const config = useConfigStore((s) => s.config);
  const isDark = config.theme === "dark";

  const [activeTab, setActiveTab] = useState<AgentTab>("strategy");
  const [catalog, setCatalog] = useState<AgentCatalogEntry[]>([]);
  const [activeAgents, setActiveAgents] = useState<ActiveAgent[]>([]);
  const [currentStrategy, setCurrentStrategy] = useState<string>("general");
  const strategySavingRef = useRef(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);

  const [soulContent, setSoulContent] = useState("");
  const [soulSaving, setSoulSaving] = useState(false);
  const soulSavingRef = useRef(false);
  const [soulMessage, setSoulMessage] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [catalogResult, controlResult, soulResult] =
        await Promise.allSettled([
          http.get<CatalogResponse>("/v1/agents/catalog"),
          http.get<{ agents: ActiveAgent[] }>("/v1/agents/control"),
          http.get<{ data: { content: string } }>("/v1/soul"),
        ]);

      if (catalogResult.status === "fulfilled") {
        const entries = catalogResult.value.entries ?? [];
        setCatalog(entries);
        const validStrategies = buildStrategyOptions(entries);
        const preferred = catalogResult.value.defaultStrategy;
        setCurrentStrategy(
          preferred && validStrategies.some((s) => s.id === preferred)
            ? preferred
            : validStrategies[0]?.id || "general",
        );
      } else {
        const err = catalogResult.reason;
        handleClientError(err, {
          module: "views:AgentAdvanced",
          action: "loadCatalog",
        });
        setCatalog([]);
        setError(err instanceof Error ? err.message : String(err));
      }

      if (controlResult.status === "fulfilled") {
        setActiveAgents(controlResult.value.agents ?? []);
      } else {
        const err = controlResult.reason;
        handleClientError(err, {
          module: "views:AgentAdvanced",
          action: "loadControl",
        });
        setActiveAgents([]);
        const controlError = err instanceof Error ? err.message : String(err);
        setError((prev) =>
          prev ? `${prev}; ${controlError}` : controlError,
        );
      }

      if (soulResult.status === "fulfilled") {
        setSoulContent(soulResult.value.data?.content ?? "");
      } else {
        const err = soulResult.reason;
        handleClientError(err, {
          module: "views:AgentAdvanced",
          action: "loadSoul",
        });
        setSoulContent("");
        setSoulMessage({
          type: "error",
          text: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSelectStrategy = async (strategyId: string) => {
    if (strategySavingRef.current) return;
    strategySavingRef.current = true;
    setMessage(null);
    try {
      await http.put("/v1/config/agent.defaultStrategy", {
        value: strategyId,
      });
      setCurrentStrategy(strategyId);
      setMessage({ type: "success", text: t("workspace.saveSuccess") });
    } catch (e) {
      handleClientError(e, {
        module: "views:AgentAdvanced",
        action: "saveStrategy",
      });
      setMessage({
        type: "error",
        text: e instanceof Error ? e.message : String(e),
      });
    } finally {
      strategySavingRef.current = false;
    }
  };

  const handleSaveSoul = async () => {
    if (!soulContent.trim()) {
      setSoulMessage({ type: "error", text: t("agent.soulEmpty") });
      return;
    }
    if (soulSavingRef.current) return;
    soulSavingRef.current = true;
    setSoulSaving(true);
    setSoulMessage(null);
    try {
      await http.put("/v1/soul", { content: soulContent });
      setSoulMessage({ type: "success", text: t("workspace.saveSuccess") });
    } catch (e) {
      handleClientError(e, {
        module: "views:AgentAdvanced",
        action: "saveSoul",
      });
      setSoulMessage({
        type: "error",
        text: e instanceof Error ? e.message : String(e),
      });
    } finally {
      soulSavingRef.current = false;
      setSoulSaving(false);
    }
  };

  // PDCA 角色不是合法 `subagent_type`，不能作为默认执行策略（选择后会被解析链拒绝）。
  const strategies = buildStrategyOptions(catalog);

  const swarmAgents = catalog
    .filter((entry) => entry.enabled !== false)
    .map((entry) => {
      const running = activeAgents.some(
        (a) =>
          a.roleAgentId === entry.agentId ||
          a.type === entry.agentId ||
          a.id === entry.agentId,
      );
      return {
        id: entry.agentId,
        name: entry.name,
        role:
          entry.source === "db"
            ? t("agent.customRole")
            : entry.source === "pdca"
              ? t("agent.pdcaRole")
              : t("agent.builtinRole"),
        status: running ? ("running" as const) : ("idle" as const),
        connections: entry.canDelegate ? ["delegate"] : [],
      };
    });

  const tabs: { key: AgentTab; labelKey: string }[] = [
    { key: "strategy", labelKey: "agent.strategySelector" },
    { key: "swarm", labelKey: "agent.swarmOrchestration" },
    { key: "identity", labelKey: "agent.identityConfig" },
    { key: "bindings", labelKey: "workspace.modelBinding" },
  ];

  return (
    <div
      className={`flex-1 overflow-hidden flex flex-col ${isDark ? "bg-gray-900" : "bg-gray-50"}`}
    >
      <div className="max-w-7xl mx-auto w-full p-6 overflow-y-auto">
        <div className="mb-6">
          <h1
            className={`text-2xl font-bold ${isDark ? "text-gray-100" : "text-gray-900"}`}
          >
            {t("agent.advancedTitle")}
          </h1>
          <p
            className={`mt-1 text-sm ${isDark ? "text-gray-400" : "text-gray-500"}`}
          >
            {t("agent.advancedDesc")}
          </p>
        </div>

        <div className="flex border-b border-gray-200 dark:border-gray-700 mb-6">
          {tabs.map((tab) => (
            <button
              key={tab.key}
              onClick={() => setActiveTab(tab.key)}
              className={`px-4 py-2 text-sm font-medium border-b-2 transition-colors ${
                activeTab === tab.key
                  ? "border-blue-500 text-blue-500"
                  : isDark
                    ? "border-transparent text-gray-400 hover:text-gray-300"
                    : "border-transparent text-gray-500 hover:text-gray-700"
              }`}
            >
              {t(tab.labelKey)}
            </button>
          ))}
        </div>

        {loading && (
          <div className="text-sm text-gray-500 dark:text-gray-400">
            {t("common.loading")}
          </div>
        )}
        {error && (
          <div className="mb-4 p-3 rounded bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-300 text-sm">
            {error}
          </div>
        )}

        <div className="space-y-6">
          {!loading && activeTab === "strategy" && (
            <>
              <AgentStrategySelector
                isDark={isDark}
                currentStrategy={currentStrategy}
                strategies={strategies}
                onSelect={(id) => void handleSelectStrategy(id)}
              />
              {message && (
                <div
                  className={`text-sm ${
                    message.type === "success"
                      ? "text-green-600 dark:text-green-400"
                      : "text-red-600 dark:text-red-400"
                  }`}
                >
                  {message.text}
                </div>
              )}
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {t("agent.strategyWiredHint")}
              </p>
            </>
          )}

          {!loading && activeTab === "swarm" && (
            <>
              <AgentSwarmView
                isDark={isDark}
                agents={swarmAgents}
                onAgentClick={(agent) => void agent}
              />
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {t("agent.swarmWiredHint")}
              </p>
              <AgentRuntimePanel isDark={isDark} />
            </>
          )}

          {!loading && activeTab === "identity" && (
            <AgentIdentityConfig
              isDark={isDark}
              content={soulContent}
              onChange={(value) => {
                setSoulContent(value);
                setSoulMessage(null);
              }}
              onSave={() => void handleSaveSoul()}
              saving={soulSaving}
              message={soulMessage}
            />
          )}

          {!loading && activeTab === "bindings" && (
            <AgentModelBindingConfig isDark={isDark} />
          )}
        </div>
      </div>
    </div>
  );
}

export default AgentAdvancedPage;
