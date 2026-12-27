import type {
  InstalledMCPServer,
  MCPTransport,
  MCPServerConfigPayload,
} from "../services/mcpMarketplaceService";

export interface MCPConfigData {
  title: string;
  description: string;
  transport: MCPTransport;
  url: string;
  command: string;
  args: string;
  authType: "none" | "bearer";
  apiKey: string;
  headers: string;
  envVars: Array<{ name: string; value: string }>;
}

export type MCPConfigImportResult =
  { ok: true; data: MCPConfigData } | { ok: false; error: string };

/** 解析导入的 MCP 配置 JSON，归一化字段类型与非法枚举。 */
export function parseMCPConfigImport(raw: string): MCPConfigImportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "导入文件不是合法 JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "导入文件必须是 JSON 对象" };
  }
  const data = parsed as Record<string, unknown>;
  const rawEnvVars = Array.isArray(data.envVars) ? data.envVars : [];
  const envVars: Array<{ name: string; value: string }> = [];
  for (const item of rawEnvVars) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const ev = item as Record<string, unknown>;
    envVars.push({
      name: typeof ev.name === "string" ? ev.name : "",
      value: typeof ev.value === "string" ? ev.value : "",
    });
  }
  return {
    ok: true,
    data: {
      title: typeof data.title === "string" ? data.title : "",
      description: typeof data.description === "string" ? data.description : "",
      transport: data.transport === "stdio" ? "stdio" : "http",
      url: typeof data.url === "string" ? data.url : "",
      command: typeof data.command === "string" ? data.command : "",
      args: typeof data.args === "string" ? data.args : "",
      authType: data.authType === "bearer" ? "bearer" : "none",
      apiKey: typeof data.apiKey === "string" ? data.apiKey : "",
      headers: typeof data.headers === "string" ? data.headers : "",
      envVars: envVars.length > 0 ? envVars : [{ name: "", value: "" }],
    },
  };
}

export function emptyMCPConfigData(): MCPConfigData {
  return {
    title: "",
    description: "",
    transport: "http",
    url: "",
    command: "",
    args: "",
    authType: "none",
    apiKey: "",
    headers: "",
    envVars: [{ name: "", value: "" }],
  };
}

/** 从已安装服务器（server.config）回填编辑表单；新添加时返回空表单。 */
export function initialMCPConfigFrom(
  server?: InstalledMCPServer | null,
): MCPConfigData {
  if (!server) return emptyMCPConfigData();

  const cfg = server.config;
  const isHttp =
    cfg.type === "http" ||
    (Boolean(cfg.url) && !cfg.command) ||
    server.transport === "http";
  const remainingHeaders: Record<string, string> = {
    ...(cfg.headers ?? {}),
  };
  let authType: "none" | "bearer" = "none";
  let apiKey = "";
  const authKey = Object.keys(remainingHeaders).find(
    (key) => key.toLowerCase() === "authorization",
  );
  if (authKey) {
    const raw = remainingHeaders[authKey] ?? "";
    if (raw.toLowerCase().startsWith("bearer ")) {
      authType = "bearer";
      apiKey = raw.slice(7).trim();
      delete remainingHeaders[authKey];
    }
  }

  const envEntries = Object.entries(cfg.env ?? {});
  return {
    title: server.title || server.name,
    description: server.description || "",
    transport: isHttp ? "http" : "stdio",
    url: isHttp ? cfg.url || "" : "",
    command: isHttp ? "" : cfg.command || "",
    args: isHttp ? "" : (cfg.args ?? []).join(" "),
    authType,
    apiKey,
    headers:
      Object.keys(remainingHeaders).length > 0
        ? JSON.stringify(remainingHeaders, null, 2)
        : "",
    envVars:
      envEntries.length > 0
        ? envEntries.map(([name, value]) => ({ name, value }))
        : [{ name: "", value: "" }],
  };
}

function parseArgs(input: string): string[] {
  const args: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(input)) !== null) {
    args.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return args;
}

export type MCPConfigPayloadResult =
  | { ok: true; payload: MCPServerConfigPayload }
  | { ok: false; errors: string[] };

/** 表单 → 后端配置 payload：解析 args/env/headers 并合入 Bearer。 */
export function mcpConfigDataToPayload(
  data: MCPConfigData,
): MCPConfigPayloadResult {
  const errors: string[] = [];
  const name = data.title.trim();
  if (!name) errors.push("名称不能为空");

  const headers: Record<string, string> = {};
  if (data.headers.trim()) {
    try {
      const parsed: unknown = JSON.parse(data.headers);
      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        Object.values(parsed as Record<string, unknown>).some(
          (value) => typeof value !== "string",
        )
      ) {
        errors.push("Headers 必须是字符串键值 JSON 对象");
      } else {
        Object.assign(headers, parsed as Record<string, string>);
      }
    } catch {
      errors.push("Headers 必须是合法 JSON");
    }
  }
  if (data.authType === "bearer" && data.apiKey.trim()) {
    headers.Authorization = `Bearer ${data.apiKey.trim()}`;
  }

  if (data.transport === "http") {
    const url = data.url.trim();
    if (!url) errors.push("HTTP 传输必须填写 URL");
    if (errors.length > 0) return { ok: false, errors };
    return {
      ok: true,
      payload: {
        name,
        title: name,
        description: data.description,
        transport: "http",
        url,
        headers,
      },
    };
  }

  const command = data.command.trim();
  if (!command) errors.push("stdio 传输必须填写命令");
  if (errors.length > 0) return { ok: false, errors };
  const env: Record<string, string> = {};
  for (const entry of data.envVars) {
    const key = entry.name.trim();
    if (key) env[key] = entry.value;
  }
  return {
    ok: true,
    payload: {
      name,
      title: name,
      description: data.description,
      transport: "stdio",
      command,
      args: parseArgs(data.args),
      env,
    },
  };
}
