/**
 * Office 能力包 manifest 与动态加载器（T2/T3）。
 *
 * 包 id 与 wire 工具名保持既有契约；加载器只做动态 `import()`，不在默认 core
 * 静态图中拖入 `@openliri/office` / `@openliri/tool-office` / `@openliri/tool-media`。
 */

import { feature as buildFeature } from 'bun:bundle';
import type { Tool } from '@openliri/infra/utils/toolContract/Tool';
import type { CapabilityPackLoader, CapabilityPackManifest } from './types';
import { tryLoadOfficeMcpTools } from './officeMcpBridge';
import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants';

const OFFICE_EDIT_TOOL_NAME = 'office:edit';
const OFFICE_EDIT_ALIAS = 'office_edit';
import { tryLoadMailCalendarMcpTools } from './mailCalendarMcpBridge';

/**
 * Phase 1A：会话内 office:edit 优先走 host 进程内实现（写共享草稿）；
 * 无活动会话时继续使用 MCP 工具（保留外部宿主/非会话既有行为）。
 */
function wrapMcpOfficeEditWithHost(
  hostTool: Tool,
  mcpTool: Tool,
  findActiveByFile: (filePath: string) => unknown
): Tool {
  return {
    ...hostTool,
    async execute(input, context) {
      const rawPath =
        input &&
        typeof input === 'object' &&
        typeof (input as Record<string, unknown>)['file_path'] === 'string'
          ? ((input as Record<string, unknown>)['file_path'] as string)
          : '';
      if (rawPath && findActiveByFile(rawPath)) {
        return hostTool.execute(input, context);
      }
      return mcpTool.execute(input, context);
    },
  } as Tool;
}

async function loadHostSessionEditTool(): Promise<{
  tool: Tool;
  pdfTool: Tool;
  sessions: {
    findActiveByFile(filePath: string): unknown;
    applyFromTool(
      filePath: string,
      input: Record<string, unknown>,
      options?: { sourceToolUseId?: string }
    ): Promise<unknown>;
  };
} | null> {
  if (buildFeature('DROP_OFFICE')) return null;
  const editMod = buildFeature('DROP_OFFICE')
    ? null
    : await import('@openliri/office-doc/edit/OfficeEditTool');
  const runtimeMod = buildFeature('DROP_OFFICE')
    ? null
    : await import('@openliri/office-doc/edit/OfficeEditSessionRuntime');
  const pdfMod = buildFeature('DROP_OFFICE')
    ? null
    : await import('@openliri/tool-office/PDFTool');
  if (!editMod || !runtimeMod || !pdfMod) return null;
  const sessions = runtimeMod.getOfficeEditSessionService();
  return {
    tool: editMod.createOfficeEditTool({ sessionToolPort: sessions }),
    pdfTool: pdfMod.createPDFTool({ sessionToolPort: sessions }),
    sessions,
  };
}

/** PDF 工具的会话内编辑优先 host 草稿；无活动会话时走 MCP/原实现。 */
function wrapMcpPdfWithHost(
  hostTool: Tool,
  mcpTool: Tool,
  findActiveByFile: (filePath: string) => unknown
): Tool {
  return {
    ...hostTool,
    async execute(input, context) {
      const record =
        input && typeof input === 'object'
          ? (input as Record<string, unknown>)
          : {};
      const rawPath =
        typeof record['filepath'] === 'string'
          ? record['filepath']
          : Array.isArray(record['filepaths']) &&
              typeof record['filepaths'][0] === 'string'
            ? (record['filepaths'][0] as string)
            : '';
      if (rawPath && findActiveByFile(rawPath)) {
        return hostTool.execute(input, context);
      }
      return mcpTool.execute(input, context);
    },
  } as Tool;
}

export const OFFICE_DOC_PACK: CapabilityPackManifest = {
  id: 'office-doc',
  tools: [
    'doc_generate',
    'pdf',
    'file_convert',
    'office:edit',
    'doc_inspect',
    'media_pdf_extract',
    'document_render',
  ],
  // #2702：与 BundledSkillLoader 真实存在的 12 个办公技能对齐
  skills: [
    'doc-workflow',
    'office-inventory',
    'office-generate',
    'office-verify',
    'office',
    'office-docx',
    'office-xlsx',
    'office-pptx',
    'office-render',
    'office-recalculate',
    'office-export-pdf',
    'office-edit',
  ],
  risk: 'write',
  npmDependencies: ['@openliri/tool-office', 'mammoth', 'xlsx'],
  sidecars: ['officecli', 'libreoffice'],
  mcpServer: 'office-mcp',
  moduleId: 'doc',
  fallback: 'builtin',
  defaultIn: ['standard', 'full'],
};

export const OFFICE_MAIL_CALENDAR_PACK: CapabilityPackManifest = {
  id: 'office-mail-calendar',
  tools: [
    'mail:send',
    'calendar:add',
    'calendar:list',
    'calendar:update',
    'calendar:delete',
  ],
  // #2702：当前没有 office-mail / office-calendar 技能，不声明不存在的技能
  skills: [],
  risk: 'high',
  requires: ['office-doc'],
  mcpServer: 'mail-calendar-mcp',
  moduleId: 'mail',
  fallback: 'builtin',
  defaultIn: ['standard', 'full'],
};

export const OFFICE_PACK_MANIFESTS: readonly CapabilityPackManifest[] = [
  OFFICE_DOC_PACK,
  OFFICE_MAIL_CALENDAR_PACK,
];

const loadOfficeDocPack: CapabilityPackLoader = async () => {
  // T6：core/personal/coding/headless 构建显式裁剪 office 领域实现
  if (buildFeature('DROP_OFFICE')) return { tools: [] };
  // T3：MCP 优先；MCP 未配置/启动失败/不可用 ⇒ 降级到内置 fallback。
  const mcp = await tryLoadOfficeMcpTools();
  if (mcp && mcp.tools.length > 0) {
    const hostEdit = await loadHostSessionEditTool();
    const tools = hostEdit
      ? mcp.tools.map((tool) =>
          tool.name === OFFICE_EDIT_TOOL_NAME || tool.name === OFFICE_EDIT_ALIAS
            ? wrapMcpOfficeEditWithHost(hostEdit.tool, tool, (filePath) =>
                hostEdit.sessions.findActiveByFile(filePath)
              )
            : tool.name === TOOL_NAME_CONSTANTS.pdf
              ? wrapMcpPdfWithHost(hostEdit.pdfTool, tool, (filePath) =>
                  hostEdit.sessions.findActiveByFile(filePath)
                )
              : tool
        )
      : mcp.tools;
    return { tools, cleanup: mcp.cleanup, backend: 'mcp' };
  }

  // ⚠️ bun:bundle 的 DCE 只清理三元/if 直接分支内的动态 import
  const [
    docGenMod,
    pdfMod,
    convertMod,
    editMod,
    docInspectMod,
    renderMod,
    pdfExtractMod,
  ] = await Promise.all([
    buildFeature('DROP_OFFICE')
      ? null
      : import('@openliri/tool-office/DocGenerateTool'),
    buildFeature('DROP_OFFICE')
      ? null
      : import('@openliri/tool-office/PDFTool'),
    buildFeature('DROP_OFFICE')
      ? null
      : import('@openliri/tool-office/FileConvertTool'),
    buildFeature('DROP_OFFICE')
      ? null
      : import('@openliri/office-doc/edit/OfficeEditTool'),
    buildFeature('DROP_OFFICE')
      ? null
      : import('@openliri/tool-media/DocInspectTool'),
    buildFeature('DROP_OFFICE')
      ? null
      : import('@openliri/tool-media/DocumentRenderTool'),
    buildFeature('DROP_OFFICE')
      ? null
      : import('@openliri/tool-media/PdfExtractTool'),
  ]);
  if (
    !docGenMod ||
    !pdfMod ||
    !convertMod ||
    !editMod ||
    !docInspectMod ||
    !renderMod ||
    !pdfExtractMod
  ) {
    return { tools: [] };
  }

  const hostEdit = await loadHostSessionEditTool();
  return {
    backend: 'builtin',
    degradedReason: 'mcp_unavailable',
    tools: [
      new docGenMod.DocGenerateTool(),
      hostEdit?.pdfTool ?? pdfMod.createPDFTool(),
      new convertMod.FileConvertTool(),
      hostEdit?.tool ?? editMod.createOfficeEditTool(),
      docInspectMod.createDocInspectTool(),
      renderMod.createDocumentRenderTool(),
      pdfExtractMod.createPdfExtractTool(),
    ],
  };
};

const loadOfficeMailCalendarPack: CapabilityPackLoader = async () => {
  if (buildFeature('DROP_OFFICE')) return { tools: [] };
  const mcp = await tryLoadMailCalendarMcpTools();
  if (mcp && mcp.tools.length > 0) {
    return { tools: mcp.tools, cleanup: mcp.cleanup, backend: 'mcp' };
  }
  const [mailMod, calendarMod] = await Promise.all([
    buildFeature('DROP_OFFICE')
      ? null
      : import('@openliri/office-mail/mail/tools/MailSendTool'),
    buildFeature('DROP_OFFICE')
      ? null
      : import('@openliri/office-calendar/tools/CalendarToolWrap'),
  ]);
  if (!mailMod || !calendarMod) return { tools: [] };
  return {
    backend: 'builtin',
    degradedReason: 'mcp_unavailable',
    tools: [
      mailMod.createMailSendTool(),
      calendarMod.createCalendarAddTool(),
      calendarMod.createCalendarListTool(),
      calendarMod.createCalendarUpdateTool(),
      calendarMod.createCalendarDeleteTool(),
    ],
  };
};

export const OFFICE_PACK_LOADERS: Readonly<
  Record<string, CapabilityPackLoader>
> = {
  'office-doc': loadOfficeDocPack,
  'office-mail-calendar': loadOfficeMailCalendarPack,
};
