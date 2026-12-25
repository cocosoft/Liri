/**
 * mediaPaths — 媒体静态 URL → 本地绝对路径解析（metadata 接口）
 */
import { http } from "../../../services/httpClient";

export async function resolveMediaAbsolutePath(
  type: "image" | "video",
  url: string,
): Promise<string | undefined> {
  const prefix =
    type === "image" ? /^\/v1\/images\/static\// : /^\/v1\/videos\/static\//;
  const rel = url.replace(prefix, "");
  const endpoint =
    type === "image" ? "/v1/images/metadata" : "/v1/videos/metadata";
  const resp = await http.get<{ path?: string }>(
    `${endpoint}?path=${encodeURIComponent(rel)}`,
  );
  return resp.ok ? resp.data?.path : undefined;
}
