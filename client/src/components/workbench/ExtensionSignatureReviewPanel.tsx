/**
 * W6：官方扩展签名审核面板（只读摘要）。
 *
 * 展示目录包的发布者、是否声明签名与安装状态；不展示原始签名值，
 * 也不替代宿主安装时的 Ed25519 验签。
 */
import { useEffect, useState } from "react";

export interface OfficialCatalogItem {
  id: string;
  label: string;
  installed: boolean;
  state?: string;
  publisher?: string;
  signature?: "present" | "missing";
  sizeBytes?: number;
}

export default function ExtensionSignatureReviewPanel() {
  const [items, setItems] = useState<OfficialCatalogItem[]>([]);

  useEffect(() => {
    let cancelled = false;
    void fetch("/v1/extensions/official")
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { catalog?: OfficialCatalogItem[] } | null) => {
        if (cancelled || !Array.isArray(data?.catalog)) return;
        setItems(data.catalog);
      })
      .catch(() => {
        // 审核摘要读取失败按空处理，不阻塞工作台
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (items.length === 0) return null;
  return (
    <section
      data-testid="extension-signature-review-panel"
      className="mb-4 rounded-lg border border-gray-200 p-3 dark:border-gray-700"
    >
      <h3 className="mb-2 text-sm font-semibold">官方扩展签名审核</h3>
      <ul className="space-y-1 text-xs">
        {items.map((item) => (
          <li
            key={item.id}
            data-extension-id={item.id}
            className="flex flex-wrap items-center gap-2 rounded border border-gray-100 p-2 dark:border-gray-700"
          >
            <span className="font-medium">{item.label}</span>
            <span className="text-gray-500">{item.id}</span>
            <span className="rounded bg-gray-100 px-1 text-gray-600 dark:bg-gray-800 dark:text-gray-300">
              {item.publisher === "openliri" ? "官方" : "社区"} · 发布者：
              {item.publisher ?? "未声明"}
            </span>
            <span
              className={
                item.signature === "present" ? "text-green-600" : "text-red-600"
              }
            >
              {item.signature === "present" ? "已声明签名" : "缺少签名"}
            </span>
            <span className="text-gray-500">
              {item.installed
                ? `已安装${item.state ? `（${item.state}）` : ""}`
                : "未安装"}
              {typeof item.sizeBytes === "number"
                ? ` · ${item.sizeBytes} bytes`
                : ""}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
