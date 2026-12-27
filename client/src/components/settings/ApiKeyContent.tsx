import { useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useApiKeyStore } from "../../stores/authStore";
import { useConfigStore } from "../../stores/configStore";
import { handleClientError } from "../../utils/handleError";
import SafetyPositionBanner from "./SafetyPositionBanner";
import { currentLocale } from "../../utils/format";

/** API 密钥管理面板 — 从 SettingsPage.tsx 提取 */
function ApiKeyContent() {
  const { t } = useTranslation();
  const { apiKeys, isLoading, error, loadApiKeys, createApiKey, deleteApiKey } =
    useApiKeyStore();
  const { config } = useConfigStore();
  const isDark = config.theme === "dark";
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newKeyName, setNewKeyName] = useState("");
  const [newKeyPermission, setNewKeyPermission] = useState<
    "read" | "write" | "admin"
  >("read");
  const [newKeyExpiresDays, setNewKeyExpiresDays] = useState("90");
  const [newKeyValue, setNewKeyValue] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    loadApiKeys();
  }, [loadApiKeys]);

  const handleCreate = async () => {
    if (!newKeyName.trim()) {
      setCreateError(t("settings.apiKeyNameRequired"));
      return;
    }
    const expiresDays = Number(newKeyExpiresDays);
    if (
      !Number.isInteger(expiresDays) ||
      expiresDays < 1 ||
      expiresDays > 3650
    ) {
      setCreateError(t("settings.apiKeyExpiresInDaysInvalid"));
      return;
    }
    setCreateError(null);
    try {
      const key = await createApiKey(
        newKeyName,
        [newKeyPermission],
        expiresDays,
      );
      setNewKeyValue(key);
      setNewKeyName("");
      setNewKeyPermission("read");
      setNewKeyExpiresDays("90");
    } catch (e) {
      setCreateError(
        e instanceof Error ? e.message : t("settings.apiKeyCreateFailed"),
      );
    }
  };

  const handleDelete = async (id: string) => {
    if (!confirm(t("settings.confirmDeleteApiKey"))) return;
    try {
      await deleteApiKey(id);
    } catch (e) {
      handleClientError(e, {
        module: "components:views:Settings",
        action: "deleteApiKey",
      });
    }
  };

  const handleCopy = async () => {
    if (newKeyValue) {
      try {
        await navigator.clipboard.writeText(newKeyValue);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      } catch (e) {
        handleClientError(e, {
          module: "components:views:Settings",
          action: "copyKey",
        });
      }
    }
  };

  const formatDate = (timestamp: number) =>
    new Date(timestamp).toLocaleString(currentLocale(), {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });

  return (
    // P2（2026-10-29）：`/apikeys` 直接把本组件挂在 `flex-1 flex`（行向）父容器下，
    // 根节点缺 `w-full` ⇒ 按内容收缩成 362px（真机实测），空态卡与将来的密钥表都被挤在左侧。
    <div className="w-full p-6">
      {/* 安全定位横幅（M1） */}
      <SafetyPositionBanner
        layer={{ primary: "user" }}
        title={t("settings.apiKeys")}
        question={t("settings.apiKeyBannerQuestion")}
        relation={t("settings.apiKeyBannerRelation")}
        isDark={isDark}
      />
      <div className="flex items-center justify-end mb-6">
        <button
          onClick={() => {
            setShowCreateModal(true);
            setNewKeyValue(null);
            setNewKeyName("");
            setCreateError(null);
          }}
          className="px-4 py-2 rounded-lg font-medium text-white bg-blue-600 hover:bg-blue-700 transition-colors"
        >
          {t("settings.createApiKey")}
        </button>
      </div>

      {(error || createError) && (
        <div className="mb-4 p-3 rounded-lg text-sm bg-red-50 dark:bg-red-900/30 text-red-600 dark:text-red-400 border border-red-200 dark:border-red-800">
          {error || createError}
        </div>
      )}

      {/* M2：API 密钥为内存存储，重启后失效提示 */}
      <div className="mb-4 p-3 rounded-lg text-xs bg-yellow-50 dark:bg-yellow-900/20 text-yellow-700 dark:text-yellow-400 border border-yellow-200 dark:border-yellow-800">
        {t("settings.apiKeyMemoryNotice")}
      </div>

      {isLoading && apiKeys.length === 0 ? (
        <div className="text-center py-12 text-gray-500">
          {t("common.loading")}
        </div>
      ) : apiKeys.length === 0 ? (
        <div className="text-center py-12 rounded-lg border bg-white dark:bg-gray-800 border-gray-200 dark:border-gray-700">
          <svg
            className="w-12 h-12 mx-auto mb-4 text-gray-400"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M15 7a2 2 0 012 2m4 0a6 6 0 01-7.743 5.743L11 17H9v2H7v2H4a1 1 0 01-1-1v-2.586a1 1 0 01.293-.707l5.964-5.964A6 6 0 1121 9z"
            />
          </svg>
          <p className="text-gray-500">{t("settings.noApiKeys")}</p>
          <p className="mt-1 text-sm text-gray-400">
            {t("settings.noApiKeysHint")}
          </p>
        </div>
      ) : (
        <div className="rounded-lg border bg-white dark:bg-gray-800 border-gray-200 dark:border-gray-700 overflow-hidden">
          <table className="w-full">
            <thead>
              <tr className="text-left text-sm border-b border-gray-200 dark:border-gray-700 text-gray-500 dark:text-gray-400">
                <th className="px-4 py-3 font-medium">{t("common.name")}</th>
                <th className="px-4 py-3 font-medium">
                  {t("settings.apiKeyColumnKey")}
                </th>
                <th className="px-4 py-3 font-medium">
                  {t("settings.apiKeyColumnPermissions")}
                </th>
                <th className="px-4 py-3 font-medium">
                  {t("settings.apiKeyColumnExpiresAt")}
                </th>
                <th className="px-4 py-3 font-medium">
                  {t("settings.createdAt")}
                </th>
                <th className="px-4 py-3 font-medium">
                  {t("settings.lastUsed")}
                </th>
                <th className="px-4 py-3 font-medium">
                  {t("settings.actions")}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
              {apiKeys.map((key) => (
                <tr key={key.id} className="text-gray-700 dark:text-gray-300">
                  <td className="px-4 py-3 font-medium">{key.name}</td>
                  <td className="px-4 py-3 font-mono text-sm">
                    {key.key_prefix}...****
                  </td>
                  <td className="px-4 py-3 text-sm">
                    <span className="flex flex-wrap gap-1">
                      {key.permissions.map((permission) => (
                        <span
                          key={permission}
                          className="px-2 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-xs"
                        >
                          {permission === "read"
                            ? t("settings.apiKeyPermissionRead")
                            : permission === "write"
                              ? t("settings.apiKeyPermissionWrite")
                              : permission === "admin"
                                ? t("settings.apiKeyPermissionAdmin")
                                : permission}
                        </span>
                      ))}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-sm">
                    {key.expires_at
                      ? formatDate(key.expires_at)
                      : t("settings.apiKeyNeverExpires")}
                  </td>
                  <td className="px-4 py-3 text-sm">
                    {formatDate(key.created_at)}
                  </td>
                  <td className="px-4 py-3 text-sm">
                    {key.last_used_at
                      ? formatDate(key.last_used_at)
                      : t("settings.neverUsed")}
                  </td>
                  <td className="px-4 py-3">
                    <button
                      onClick={() => handleDelete(key.id)}
                      className="text-sm text-red-600 dark:text-red-400 hover:underline"
                    >
                      {t("common.delete")}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {showCreateModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
          <div className="max-w-md w-full mx-4 p-6 rounded-xl bg-white dark:bg-gray-800">
            {newKeyValue ? (
              <>
                <h3 className="text-lg font-semibold text-gray-900 dark:text-gray-100 mb-4">
                  {t("settings.apiKeyCreatedTitle")}
                </h3>
                <div className="p-3 rounded bg-gray-50 dark:bg-gray-700">
                  <code className="text-sm break-all text-gray-800 dark:text-gray-200">
                    {newKeyValue}
                  </code>
                </div>
                <p className="text-xs text-red-500 mt-2">
                  {t("settings.apiKeyCopyHint")}
                </p>
                <div className="flex gap-2 mt-4">
                  <button
                    onClick={handleCopy}
                    className="flex-1 px-4 py-2 text-sm rounded-lg bg-blue-600 hover:bg-blue-700 text-white"
                  >
                    {copied ? t("settings.copied") : t("settings.apiKeyCopy")}
                  </button>
                  <button
                    onClick={() => setShowCreateModal(false)}
                    className="px-4 py-2 text-sm rounded-lg bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-700 dark:text-gray-300"
                  >
                    {t("common.close")}
                  </button>
                </div>
              </>
            ) : (
              <>
                <h3 className="text-lg font-semibold text-gray-900 dark:text-gray-100 mb-4">
                  {t("settings.apiKeyCreateNew")}
                </h3>
                <input
                  type="text"
                  value={newKeyName}
                  onChange={(e) => setNewKeyName(e.target.value)}
                  placeholder={t("settings.apiKeyName")}
                  className="w-full px-3 py-2 text-sm border rounded bg-white dark:bg-gray-700 border-gray-300 dark:border-gray-600 text-gray-900 dark:text-gray-100 mb-4"
                  autoFocus
                />
                <label
                  htmlFor="api-key-permission"
                  className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
                >
                  {t("settings.apiKeyPermission")}
                </label>
                <select
                  id="api-key-permission"
                  value={newKeyPermission}
                  onChange={(e) =>
                    setNewKeyPermission(
                      e.target.value as "read" | "write" | "admin",
                    )
                  }
                  className="w-full px-3 py-2 text-sm border rounded bg-white dark:bg-gray-700 border-gray-300 dark:border-gray-600 text-gray-900 dark:text-gray-100 mb-4"
                >
                  <option value="read">
                    {t("settings.apiKeyPermissionRead")}
                  </option>
                  <option value="write">
                    {t("settings.apiKeyPermissionWrite")}
                  </option>
                  <option value="admin">
                    {t("settings.apiKeyPermissionAdmin")}
                  </option>
                </select>
                <label
                  htmlFor="api-key-expires-days"
                  className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1"
                >
                  {t("settings.apiKeyExpiresInDays")}
                </label>
                <input
                  id="api-key-expires-days"
                  type="number"
                  min={1}
                  max={3650}
                  value={newKeyExpiresDays}
                  onChange={(e) => setNewKeyExpiresDays(e.target.value)}
                  className="w-full px-3 py-2 text-sm border rounded bg-white dark:bg-gray-700 border-gray-300 dark:border-gray-600 text-gray-900 dark:text-gray-100 mb-4"
                />
                <div className="flex gap-2">
                  <button
                    onClick={handleCreate}
                    className="flex-1 px-4 py-2 text-sm rounded-lg bg-blue-600 hover:bg-blue-700 text-white"
                  >
                    {t("common.create")}
                  </button>
                  <button
                    onClick={() => setShowCreateModal(false)}
                    className="px-4 py-2 text-sm rounded-lg bg-gray-200 dark:bg-gray-700 hover:bg-gray-300 dark:hover:bg-gray-600 text-gray-700 dark:text-gray-300"
                  >
                    {t("common.cancel")}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default ApiKeyContent;
