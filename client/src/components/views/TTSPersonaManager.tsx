import { useState, useEffect, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { TTSPersonaEditor } from "./TTSPersonaEditor";
import { http as apiHttp } from "../../services/httpClient";
import { toastError } from "../../stores/toastStore";
import { handleClientError } from "../../utils/handleError";

/**
 * TTS 人设管理模块
 *
 * 提供人设的列表展示、创建、编辑、删除功能。
 * 支持默认人设标记、Agent 绑定信息展示。
 * 初始化时调用 GET /v1/tts/personas 获取人设列表。
 */
interface TTSPersona {
  id: string;
  name: string;
  description?: string;
  provider: string;
  voice: string;
  speed: number;
  language: string;
  format?: string;
}

/** Agent 绑定信息 */
interface AgentBinding {
  agentId: string;
  agentName: string;
}

interface PersonaBindings {
  personaId: string;
  agents: AgentBinding[];
}

export function TTSPersonaManager() {
  const { t } = useTranslation();
  const [personas, setPersonas] = useState<TTSPersona[]>([]);
  const [loading, setLoading] = useState(true);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingPersona, setEditingPersona] = useState<TTSPersona | null>(null);
  const [defaultPersonaId, setDefaultPersonaId] = useState<string | null>(null);
  const [bindings, setBindings] = useState<Record<string, AgentBinding[]>>({});
  const [settingDefault, setSettingDefault] = useState<string | null>(null);

  /** 加载人设列表 */
  const loadPersonas = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiHttp.get<TTSPersona[]>("/v1/tts/personas");
      if (res.ok && Array.isArray(res.data)) {
        setPersonas(res.data);
      } else {
        const message = t("tts.loadPersonaFailed", "加载人设失败");
        toastError(new Error(message));
      }
    } catch (err) {
      // issue #2231：加载失败可见反馈，不静默保持空列表
      const message =
        err instanceof Error && err.message.trim()
          ? err.message
          : t("tts.loadPersonaFailed", "加载人设失败");
      toastError(new Error(message));
      handleClientError(err, {
        module: "ui:tts-persona",
        action: "loadPersonas",
      });
    } finally {
      setLoading(false);
    }
  }, [t]);

  /** 加载默认人设 */
  const loadDefaultPersona = useCallback(async () => {
    try {
      const res = await apiHttp.get<{ id?: string } | null>(
        "/v1/tts/personas/default",
      );
      if (res.ok) {
        setDefaultPersonaId(res.data?.id || null);
      }
    } catch {
      // 后端尚未实现时保持 null
    }
  }, []);

  /** 加载 Agent 绑定信息 */
  const loadBindings = useCallback(async () => {
    try {
      const res = await apiHttp.get<PersonaBindings[]>(
        "/v1/tts/personas/bindings",
      );
      if (res.ok && Array.isArray(res.data)) {
        const map: Record<string, AgentBinding[]> = {};
        for (const b of res.data) {
          map[b.personaId] = b.agents;
        }
        setBindings(map);
      }
    } catch {
      // 后端尚未实现时保持空
    }
  }, []);

  useEffect(() => {
    loadPersonas();
    loadDefaultPersona();
    loadBindings();
  }, [loadPersonas, loadDefaultPersona, loadBindings]);

  /** 打开新建弹窗 */
  const handleCreate = () => {
    setEditingPersona(null);
    setEditorOpen(true);
  };

  /** 打开编辑弹窗 */
  const handleEdit = (persona: TTSPersona) => {
    setEditingPersona(persona);
    setEditorOpen(true);
  };

  /** 删除人设 */
  const handleDelete = async (id: string) => {
    if (
      !window.confirm(
        t("tts.deletePersonaConfirm", "确定删除该人设吗？此操作不可撤销"),
      )
    ) {
      return;
    }
    try {
      const res = await apiHttp.delete(`/v1/tts/personas/${id}`);
      if (!res.ok) throw new Error(t("tts.deletePersonaFailed"));
      await Promise.all([loadPersonas(), loadDefaultPersona(), loadBindings()]);
    } catch (err) {
      const message =
        err instanceof Error && err.message.trim()
          ? err.message
          : t("tts.deletePersonaFailed");
      toastError(new Error(message));
      handleClientError(err, {
        module: "ui:tts-persona",
        action: "deletePersona",
      });
    }
  };

  /** 设为默认人设 */
  const handleSetDefault = async (id: string) => {
    setSettingDefault(id);
    try {
      const res = await apiHttp.put(`/v1/tts/personas/${id}/default`, {
        setDefault: true,
      });
      if (res.ok) {
        setDefaultPersonaId(id);
      } else {
        throw new Error(t("tts.setDefaultFailed", "设置默认人设失败"));
      }
    } catch (err) {
      const message =
        err instanceof Error && err.message.trim()
          ? err.message
          : t("tts.setDefaultFailed", "设置默认人设失败");
      toastError(new Error(message));
      handleClientError(err, {
        module: "ui:tts-persona",
        action: "setDefaultPersona",
      });
    } finally {
      setSettingDefault(null);
    }
  };

  return (
    <>
      <Card size="sm" className="mb-6">
        <CardHeader>
          <CardTitle>{t("tts.personaManagerTitle")}</CardTitle>
          <p className="text-sm text-muted-foreground">
            {t("tts.personaManagerDesc")}
          </p>
        </CardHeader>
        <CardContent>
          {/* 新建按钮 */}
          <div className="mb-4">
            <Button variant="outline" onClick={handleCreate} size="sm">
              + {t("tts.newPersona")}
            </Button>
          </div>

          {/* 加载中 */}
          {loading && (
            <div className="text-center py-8 text-sm text-muted-foreground">
              {t("common.loading")}
            </div>
          )}

          {/* 空状态 */}
          {!loading && personas.length === 0 && (
            <div className="text-center py-8 text-sm text-muted-foreground">
              {t("tts.noPersonas")}
            </div>
          )}

          {/* 人设列表 */}
          {!loading && personas.length > 0 && (
            <div className="space-y-2">
              {personas.map((persona) => {
                const isDefault = persona.id === defaultPersonaId;
                const agentBindings = bindings[persona.id];

                return (
                  <div
                    key={persona.id}
                    className="flex items-center justify-between p-3 bg-gray-50 dark:bg-gray-700/50 rounded"
                  >
                    <div className="flex-1 min-w-0 mr-2">
                      <div className="flex items-center gap-2">
                        <p className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">
                          {persona.name}
                        </p>
                        {/* 默认标记 */}
                        {isDefault && (
                          <span className="inline-flex items-center px-1.5 py-0.5 rounded text-xs font-medium bg-yellow-100 dark:bg-yellow-900/30 text-yellow-800 dark:text-yellow-200">
                            ★ {t("tts.defaultLabel")}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground truncate">
                        {persona.description ?? t("tts.noDescription")}
                        {" · "}
                        {persona.provider} / {persona.voice}
                        {persona.format ? ` / ${persona.format}` : ""}
                      </p>
                      {/* Agent 绑定信息 */}
                      {agentBindings && agentBindings.length > 0 && (
                        <p className="text-xs text-blue-600 dark:text-blue-400 mt-0.5">
                          {t("tts.boundAgents", {
                            count: agentBindings.length,
                          })}
                          {agentBindings.map((a) => a.agentName).join("、")}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {/* 设为默认（非当前默认时显示） */}
                      {!isDefault && (
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => handleSetDefault(persona.id)}
                          disabled={settingDefault === persona.id}
                          title={t("tts.setDefault")}
                        >
                          {settingDefault === persona.id
                            ? "..."
                            : t("tts.setDefault")}
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => handleEdit(persona)}
                      >
                        {t("common.edit")}
                      </Button>
                      <Button
                        variant="destructive"
                        size="xs"
                        onClick={() => handleDelete(persona.id)}
                      >
                        {t("common.delete")}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {/* 人设编辑器弹窗 */}
      <TTSPersonaEditor
        open={editorOpen}
        onOpenChange={setEditorOpen}
        persona={editingPersona}
        onSaved={() => {
          void loadPersonas();
          void loadDefaultPersona();
          void loadBindings();
        }}
      />
    </>
  );
}
