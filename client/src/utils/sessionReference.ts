export const SESSION_REFERENCE_SCHEME = "liri-session:";

/** 与 packages/service SessionReference 保持同构的 canonical URI 编码 */
export function encodeSessionReferenceUri(sessionId: string): string {
  if (!sessionId) throw new Error("sessionId must be non-empty");
  const bytes = new TextEncoder().encode(JSON.stringify(sessionId));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const payload = btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
  return `${SESSION_REFERENCE_SCHEME}${payload}`;
}

export function formatSessionReferenceMention(input: {
  sessionId: string;
  label?: string;
}): string {
  const label = input.label?.trim() || input.sessionId;
  const escaped = label.replace(/([\\\]])/g, "\\$1");
  return `@[${escaped}](${encodeSessionReferenceUri(input.sessionId)})`;
}
