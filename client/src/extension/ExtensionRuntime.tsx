/**
 * T8：ExtensionRuntime — 渲染第三方 Workbench UI（iframe sandbox / declarative）。
 *
 * 只渲染扩展提供的页面；核心控制面页不由扩展接管。
 */

import type { CSSProperties, Ref } from "react";
import {
  createSandboxedIframeProps,
  validateExtensionBridgeMessage,
} from "./iframeBridge";

export interface ExtensionRuntimeManifest {
  id: string;
  moduleId: string;
  workbench: {
    ui: {
      mode: "iframe" | "webview" | "declarative" | "trusted";
      entry?: string;
      apiVersion: number;
      schema?: Record<string, unknown>;
    };
  };
}

export interface ExtensionRuntimeProps {
  manifest: ExtensionRuntimeManifest;
  allowedOrigin?: string;
  height?: number;
  iframeRef?: Ref<HTMLIFrameElement>;
  onLoad?: () => void;
}

export default function ExtensionRuntime({
  manifest,
  allowedOrigin,
  height = 480,
  iframeRef,
  onLoad,
}: ExtensionRuntimeProps) {
  const ui = manifest.workbench.ui;
  if (ui.mode === "iframe" || ui.mode === "webview") {
    if (!ui.entry) {
      return (
        <div role="alert" data-testid="extension-runtime-error">
          Extension entry is missing
        </div>
      );
    }
    const props = createSandboxedIframeProps(ui.entry);
    return (
      <iframe
        ref={iframeRef}
        onLoad={onLoad}
        title={manifest.id}
        {...props}
        data-extension-id={manifest.id}
        data-allowed-origin={allowedOrigin ?? ""}
        style={{ width: "100%", height, border: "none" } as CSSProperties}
      />
    );
  }
  if (ui.mode === "declarative") {
    const schema = (ui.schema ?? {}) as {
      title?: string;
      type?: "form" | "card" | "table";
      fields?: Array<{ name: string; label?: string; type?: string }>;
      columns?: string[];
      rows?: Array<Record<string, unknown>>;
    };
    return (
      <section
        data-testid="extension-runtime-declarative"
        data-extension-id={manifest.id}
        className="rounded-lg border border-gray-200 p-4 dark:border-gray-700"
      >
        {schema.title && <h3 className="mb-2 font-semibold">{schema.title}</h3>}
        {schema.type === "table" && Array.isArray(schema.rows) ? (
          <table className="w-full text-sm">
            <thead>
              <tr>
                {(schema.columns ?? []).map((col) => (
                  <th key={col} className="text-left">
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {schema.rows.map((row, index) => (
                <tr key={index}>
                  {(schema.columns ?? []).map((col) => (
                    <td key={col}>{String(row[col] ?? "")}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <form>
            {(schema.fields ?? []).map((field) => (
              <label key={field.name} className="mb-2 block text-sm">
                <span>{field.label ?? field.name}</span>
                <input
                  name={field.name}
                  type={field.type ?? "text"}
                  className="ml-2 rounded border px-2 py-1"
                />
              </label>
            ))}
          </form>
        )}
      </section>
    );
  }
  return (
    <div role="alert" data-testid="extension-runtime-error">
      Unsupported extension UI mode: {ui.mode}
    </div>
  );
}

export function onExtensionBridgeMessage(
  event: { data: unknown; origin: string },
  options: { allowedOrigin: string; version?: number },
): boolean {
  return validateExtensionBridgeMessage(event.data, {
    allowedOrigin: options.allowedOrigin,
    origin: event.origin,
    version: options.version,
  }).ok;
}
