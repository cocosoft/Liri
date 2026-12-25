export interface TurnMetadataSummary {
  files: string[];
  agents: string[];
  attachments: string[];
  mcpTools: string[];
  webSearches: number;
  toolCount: number;
}

export function formatTurnMetadataSummary(
  metadata: TurnMetadataSummary | undefined | null,
): string[] {
  if (!metadata) return [];
  const parts: string[] = [];
  if (metadata.toolCount > 0) parts.push(`工具 ${metadata.toolCount}`);
  if (metadata.files.length > 0) parts.push(`文件 ${metadata.files.length}`);
  if (metadata.agents.length > 0) parts.push(`子代理 ${metadata.agents.length}`);
  if (metadata.mcpTools.length > 0) parts.push(`MCP ${metadata.mcpTools.length}`);
  if (metadata.webSearches > 0) parts.push(`搜索 ${metadata.webSearches}`);
  if (metadata.attachments.length > 0) {
    parts.push(`附件 ${metadata.attachments.length}`);
  }
  return parts;
}
