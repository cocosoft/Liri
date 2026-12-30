/**
 * Office 能力包 manifest 与动态加载器（T2/T3）。
 *
 * 包 id 与 wire 工具名保持既有契约；加载器只做动态 `import()`，不在默认 core
 * 静态图中拖入 `@openliri/office` / `@openliri/tool-office` / `@openliri/tool-media`。
 */

import type {
  CapabilityPackLoader,
  CapabilityPackManifest,
} from './types';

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
  skills: ['office-edit', 'office-render', 'office-verify', 'doc-workflow'],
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
  skills: ['office-mail', 'office-calendar'],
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
  const [
    { DocGenerateTool },
    { createPDFTool },
    { FileConvertTool },
    { createOfficeEditTool },
    { createDocInspectTool },
    { createDocumentRenderTool },
    { createPdfExtractTool },
  ] = await Promise.all([
    import('@openliri/tool-office/DocGenerateTool'),
    import('@openliri/tool-office/PDFTool'),
    import('@openliri/tool-office/FileConvertTool'),
    import('@openliri/office/doc/edit/OfficeEditTool'),
    import('@openliri/tool-media/DocInspectTool'),
    import('@openliri/tool-media/DocumentRenderTool'),
    import('@openliri/tool-media/PdfExtractTool'),
  ]);

  return {
    tools: [
      new DocGenerateTool(),
      createPDFTool(),
      new FileConvertTool(),
      createOfficeEditTool(),
      createDocInspectTool(),
      createDocumentRenderTool(),
      createPdfExtractTool(),
    ],
  };
};

export const OFFICE_PACK_LOADERS: Readonly<
  Record<string, CapabilityPackLoader>
> = {
  'office-doc': loadOfficeDocPack,
};
