/**
 * officeBlob — 统一解析办公文件下载响应为 Blob
 * 兼容 httpClient 的 { ok, data }、旧式 Response 与原始 Blob 形态；ok:false 抛出错误。
 */

export async function resolveDocBlob(
  res: unknown,
  fallbackMessage: string,
): Promise<Blob> {
  const wrapped = res as
    | { ok?: boolean; error?: { message?: string }; data?: unknown }
    | undefined;
  if (wrapped?.ok === false) {
    throw new Error(wrapped.error?.message ?? fallbackMessage);
  }
  if (res instanceof Blob) return res;
  const maybeResponse = res as { blob?: () => Promise<Blob> } | undefined;
  if (typeof maybeResponse?.blob === "function") {
    return maybeResponse.blob();
  }
  if (wrapped?.data instanceof Blob) return wrapped.data;
  return new Blob([String(res)]);
}
