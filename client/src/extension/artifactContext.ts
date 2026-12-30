/**
 * W5：扩展页产物上下文事件（宿主 → iframe HostBridge event）。
 */
export interface ArtifactContextMessage {
  kind: "liri-host-bridge-event";
  version: 1;
  event: "artifact.open";
  artifactId?: string;
  path?: string;
}

export function buildArtifactContextMessage(
  artifactId: string | null | undefined,
  path: string | null | undefined,
): ArtifactContextMessage | null {
  const id = typeof artifactId === "string" ? artifactId.trim() : "";
  const filePath = typeof path === "string" ? path.trim() : "";
  if (!id && !filePath) return null;
  return {
    kind: "liri-host-bridge-event",
    version: 1,
    event: "artifact.open",
    ...(id ? { artifactId: id.slice(0, 200) } : {}),
    ...(filePath ? { path: filePath.slice(0, 500) } : {}),
  };
}
