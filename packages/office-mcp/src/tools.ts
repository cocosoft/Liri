/**
 * office-mcp 工具清单与执行适配（T3）。
 *
 * 工具名保持跨宿主稳定：`doc_generate` / `office_edit` / `pdf` / `file_convert` /
 * `document_render`。宿主侧可把 `office_edit` 映射回旧 wire 名 `office:edit`。
 */

import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
import type {
  CallToolResult,
  Tool as McpToolDefinition,
} from '@modelcontextprotocol/sdk/types.js';

const MAX_DESCRIPTION_CHARS = 800;

export const OFFICE_MCP_TOOL_NAMES = [
  'doc_generate',
  'office_edit',
  'pdf',
  'file_convert',
  'document_render',
  'doc_inspect',
  'media_pdf_extract',
] as const;

export type OfficeMcpToolName = (typeof OFFICE_MCP_TOOL_NAMES)[number];

interface ParamDef {
  name: string;
  type: string;
  description: string;
  required?: boolean;
  enum?: readonly string[];
}

interface OfficeMcpToolSpec {
  name: OfficeMcpToolName;
  liriName: string;
  description: string;
  params: readonly ParamDef[];
}

const TOOL_SPECS: readonly OfficeMcpToolSpec[] = [
  {
    name: 'doc_generate',
    liriName: 'doc_generate',
    description:
      'Generate a Word/Excel/PPT/HTML document from title + content (or content_file) and write it to a workspace path. Prefer officecli when available; native generator fallback keeps basic workflows usable.',
    params: [
      {
        name: 'title',
        type: 'string',
        description: 'Document title and base filename',
        required: true,
      },
      {
        name: 'content',
        type: 'string',
        description: 'Document body (Markdown/text)',
      },
      {
        name: 'content_file',
        type: 'string',
        description: 'Path to source content file',
      },
      {
        name: 'type',
        type: 'string',
        description: 'Output type',
        enum: ['docx', 'xlsx', 'pptx', 'html'],
      },
      { name: 'language', type: 'string', description: 'Document language' },
      {
        name: 'template',
        type: 'string',
        description: 'Built-in template id',
        enum: ['weekly-report', 'meeting-minutes', 'tech-design', 'prd'],
      },
      { name: 'fontName', type: 'string', description: 'Font family' },
      { name: 'fontSize', type: 'number', description: 'Font size' },
      {
        name: 'visual_check',
        type: 'boolean',
        description: 'Render and visually check output',
      },
      { name: 'export_pdf', type: 'boolean', description: 'Also export PDF' },
    ],
  },
  {
    name: 'office_edit',
    liriName: 'office:edit',
    description:
      'Locally edit an existing docx/xlsx/pptx document and save a copy to a workspace path. Use op=help/query first when structure is unknown. Original file is not modified in place unless save_mode allows it.',
    params: [
      {
        name: 'file_path',
        type: 'string',
        description: 'Existing document path',
        required: true,
      },
      {
        name: 'op',
        type: 'string',
        description: 'Operation, e.g. query/help/replace-text/add/remove/move',
      },
      { name: 'path', type: 'string', description: 'Target node path' },
      { name: 'selector', type: 'string', description: 'Query selector' },
      {
        name: 'parent',
        type: 'string',
        description: 'Parent node path for add',
      },
      { name: 'type', type: 'string', description: 'Node type for add' },
      { name: 'verb', type: 'string', description: 'Edit verb' },
      { name: 'props', type: 'object', description: 'Operation properties' },
      { name: 'to', type: 'string', description: 'Move destination' },
      { name: 'after', type: 'string', description: 'Move after node' },
      { name: 'before', type: 'string', description: 'Move before node' },
      {
        name: 'path2',
        type: 'string',
        description: 'Second node path for swap',
      },
      { name: 'commands', type: 'array', description: 'Batch edit commands' },
      { name: 'mode', type: 'string', description: 'Output mode' },
      { name: 'compact', type: 'boolean', description: 'Compact query output' },
      { name: 'save_mode', type: 'string', description: 'Save mode' },
      { name: 'output_path', type: 'string', description: 'Output path' },
      {
        name: 'overwrite',
        type: 'boolean',
        description: 'Overwrite output path if exists',
      },
      {
        name: 'visual_check',
        type: 'boolean',
        description: 'Render and visually check result',
      },
    ],
  },
  {
    name: 'pdf',
    liriName: 'pdf',
    description:
      'Generate, merge, split, rotate, crop, watermark, or inspect PDF files. Generated artifacts are written to workspace paths and returned as path references.',
    params: [
      {
        name: 'action',
        type: 'string',
        description:
          'Action: generate/merge/split/rotate/crop/watermark/page_numbers/set_metadata/info/extract',
      },
      { name: 'title', type: 'string', description: 'PDF title (generate)' },
      {
        name: 'content',
        type: 'string',
        description: 'PDF body content (generate)',
      },
      {
        name: 'content_file',
        type: 'string',
        description: 'Source content file',
      },
      {
        name: 'filename',
        type: 'string',
        description: 'Output filename (generate)',
      },
      { name: 'filepath', type: 'string', description: 'Input PDF path' },
      { name: 'filepaths', type: 'array', description: 'Input PDF paths' },
      { name: 'pages', type: 'string', description: 'Page selection/range' },
      { name: 'output_path', type: 'string', description: 'Output PDF path' },
    ],
  },
  {
    name: 'file_convert',
    liriName: 'file_convert',
    description:
      'Convert files (docx/xlsx/pptx/pdf/html/markdown/csv and more) to Markdown or target formats. Returns converted content or output artifact path.',
    params: [
      {
        name: 'file_path',
        type: 'string',
        description: 'Source file path',
        required: true,
      },
      {
        name: 'format',
        type: 'string',
        description: 'Source format (auto-detected if omitted)',
      },
      {
        name: 'target_format',
        type: 'string',
        description: 'Target format',
        enum: ['md', 'docx', 'pdf', 'xlsx', 'pptx'],
      },
      { name: 'offset', type: 'number', description: 'Content offset' },
      { name: 'limit', type: 'number', description: 'Content limit' },
    ],
  },
  {
    name: 'document_render',
    liriName: 'document_render',
    description:
      'Render pages of an Office/PDF document to image files in a workspace/temp directory. Returns artifact paths and page metadata; never returns base64 image data.',
    params: [
      {
        name: 'file_path',
        type: 'string',
        description: 'Document path',
        required: true,
      },
      {
        name: 'pageRange',
        type: 'string',
        description: 'Page range, e.g. 1-3',
      },
      { name: 'sheet', type: 'string', description: 'Spreadsheet sheet name' },
      { name: 'range', type: 'string', description: 'Spreadsheet cell range' },
      { name: 'dpi', type: 'number', description: 'Render DPI' },
      { name: 'format', type: 'string', description: 'Output image format' },
      {
        name: 'attachToContext',
        type: 'boolean',
        description: 'Attach rendered images to host context',
      },
    ],
  },
  {
    name: 'doc_inspect',
    liriName: 'doc_inspect',
    description:
      'Read-only first-hop overview of any document: format, page count, text coverage, OCR needs, and recommended next channel. Does not return document body.',
    params: [
      {
        name: 'filePath',
        type: 'string',
        description: 'Document path',
        required: true,
      },
      {
        name: 'pages',
        type: 'string',
        description: 'Optional page selection/range',
      },
      {
        name: 'probeBytes',
        type: 'number',
        description: 'Header probe size in bytes',
      },
    ],
  },
  {
    name: 'media_pdf_extract',
    liriName: 'media_pdf_extract',
    description:
      'Extract text/tables or render selected PDF pages with explicit character budget and OCR/vision fallback; never returns inline base64.',
    params: [
      {
        name: 'input',
        type: 'string',
        description: 'Input PDF path',
        required: true,
      },
      {
        name: 'mode',
        type: 'string',
        description: 'Extraction mode',
        enum: ['auto', 'text', 'ocr', 'vision', 'render'],
      },
      {
        name: 'pages',
        type: 'string',
        description: 'Optional page selection/range',
      },
      {
        name: 'maxChars',
        type: 'number',
        description: 'Maximum total characters',
      },
      {
        name: 'allowCloudUpload',
        type: 'boolean',
        description: 'Allow cloud vision upload when mode=vision',
      },
      { name: 'dpi', type: 'number', description: 'Render DPI' },
      { name: 'format', type: 'string', description: 'Render image format' },
      {
        name: 'languages',
        type: 'array',
        description: 'OCR language list',
      },
      { name: 'prompt', type: 'string', description: 'Vision prompt' },
    ],
  },
];

function truncateDescription(text: string): string {
  if (text.length <= MAX_DESCRIPTION_CHARS) return text;
  return `${text.slice(0, MAX_DESCRIPTION_CHARS - 1)}…`;
}

export function getOfficeMcpToolDefinitions(): McpToolDefinition[] {
  return TOOL_SPECS.map((spec) => ({
    name: spec.name,
    description: truncateDescription(spec.description),
    inputSchema: {
      type: 'object' as const,
      properties: Object.fromEntries(
        spec.params.map((p) => [
          p.name,
          {
            type: p.type,
            description: p.description,
            ...(p.enum ? { enum: [...p.enum] } : {}),
          },
        ])
      ),
      required: spec.params.filter((p) => p.required).map((p) => p.name),
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
    },
  }));
}

export interface ExecuteOfficeMcpOptions {
  workspaceRoot?: string;
  signal?: AbortSignal;
}

type LiriTool = {
  execute: (
    input: Record<string, unknown>,
    context: never
  ) => Promise<Record<string, unknown>>;
};

async function createLiriTool(name: OfficeMcpToolName): Promise<LiriTool> {
  switch (name) {
    case 'doc_generate': {
      const { DocGenerateTool } =
        await import('@openliri/tool-office/DocGenerateTool');
      return new DocGenerateTool() as unknown as LiriTool;
    }
    case 'office_edit': {
      const { createOfficeEditTool } =
        await import('@openliri/office/doc/edit/OfficeEditTool');
      return createOfficeEditTool() as unknown as LiriTool;
    }
    case 'pdf': {
      const { createPDFTool } = await import('@openliri/tool-office/PDFTool');
      return createPDFTool() as unknown as LiriTool;
    }
    case 'file_convert': {
      const { FileConvertTool } =
        await import('@openliri/tool-office/FileConvertTool');
      return new FileConvertTool() as unknown as LiriTool;
    }
    case 'document_render': {
      const { createDocumentRenderTool } =
        await import('@openliri/tool-media/DocumentRenderTool');
      return createDocumentRenderTool() as unknown as LiriTool;
    }
    case 'doc_inspect': {
      const { createDocInspectTool } =
        await import('@openliri/tool-media/DocInspectTool');
      return createDocInspectTool() as unknown as LiriTool;
    }
    case 'media_pdf_extract': {
      const { createPdfExtractTool } =
        await import('@openliri/tool-media/PdfExtractTool');
      return createPdfExtractTool() as unknown as LiriTool;
    }
  }
}

function stripInlineBinary(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripInlineBinary);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (/base64|dataurl|data_url|inlinebinary/iu.test(key)) continue;
      if (typeof val === 'string' && /^data:[^;]+;base64,/iu.test(val)) {
        out[key] = '<inline binary omitted>';
        continue;
      }
      out[key] = stripInlineBinary(val);
    }
    return out;
  }
  return value;
}

function collectArtifactPaths(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    if (
      /(?:^|[\\/])[^\\/]+\.(?:docx|xlsx|pptx|pdf|html|md|png|jpg|jpeg|webp)$/iu.test(
        value
      )
    ) {
      out.push(value);
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectArtifactPaths(item, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (/path|file|artifact/iu.test(key)) collectArtifactPaths(val, out);
      else if (val && typeof val === 'object') collectArtifactPaths(val, out);
    }
  }
  return out;
}

function isWithinWorkspace(target: string, workspaceRoot: string): boolean {
  const root = resolve(workspaceRoot);
  const resolved = resolve(target);
  return (
    resolved === root ||
    resolved.startsWith(`${root}${process.platform === 'win32' ? '\\' : '/'}`)
  );
}

function normalizeOfficeArgs(
  args: Record<string, unknown>,
  workspaceRoot: string
): { args?: Record<string, unknown>; error?: string } {
  const pathKeys = new Set([
    'file_path',
    'filepath',
    'content_file',
    'output_path',
    'filename',
    'filePath',
    'input',
  ]);
  const normalized: Record<string, unknown> = { ...args };
  const checkPath = (raw: unknown): string | null => {
    if (typeof raw !== 'string' || raw.trim() === '') return null;
    const target = isAbsolute(raw) ? raw : resolve(workspaceRoot, raw);
    if (!isWithinWorkspace(target, workspaceRoot)) {
      return `Path escapes workspace root: ${raw}`;
    }
    return null;
  };
  for (const key of pathKeys) {
    const error = checkPath(normalized[key]);
    if (error) return { error };
    if (typeof normalized[key] === 'string' && normalized[key]) {
      const raw = normalized[key] as string;
      normalized[key] = isAbsolute(raw) ? raw : resolve(workspaceRoot, raw);
    }
  }
  if (Array.isArray(normalized['filepaths'])) {
    const list: string[] = [];
    for (const raw of normalized['filepaths']) {
      const error = checkPath(raw);
      if (error) return { error };
      list.push(
        typeof raw === 'string' && !isAbsolute(raw)
          ? resolve(workspaceRoot, raw)
          : String(raw)
      );
    }
    normalized['filepaths'] = list;
  }
  return { args: normalized };
}

/** 把工具落到宿主输出/临时目录的产物复制到工作区内，并返回路径映射 */
function relocateArtifactsIntoWorkspace(
  data: unknown,
  workspaceRoot: string
): { data: unknown; pathMap: Map<string, string> } {
  const pathMap = new Map<string, string>();
  const rewrite = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return pathMap.get(value) ?? value;
    }
    if (Array.isArray(value)) return value.map(rewrite);
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(
        value as Record<string, unknown>
      )) {
        if (
          typeof val === 'string' &&
          /path|file/iu.test(key) &&
          isAbsolute(val) &&
          !isWithinWorkspace(val, workspaceRoot) &&
          existsSync(val) &&
          statSync(val).isFile()
        ) {
          const destDir = resolve(workspaceRoot, 'artifacts');
          mkdirSync(destDir, { recursive: true });
          const dest = resolve(destDir, basename(val));
          if (!existsSync(dest)) copyFileSync(val, dest);
          pathMap.set(val, dest);
          out[key] = dest;
          continue;
        }
        out[key] = rewrite(val);
      }
      return out;
    }
    return value;
  };
  return { data: rewrite(data), pathMap };
}

export async function executeOfficeMcpTool(
  name: string,
  args: Record<string, unknown>,
  options: ExecuteOfficeMcpOptions = {}
): Promise<CallToolResult> {
  const normalized = name.replace(/:/gu, '_');
  const spec = TOOL_SPECS.find((item) => item.name === normalized);
  if (!spec) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: false,
            tool: name,
            error: `Unknown office tool: ${name}`,
            failureKind: 'invalid_tool',
          }),
        },
      ],
    };
  }

  const workspaceRoot = resolve(
    options.workspaceRoot ??
      process.env['OFFICE_MCP_WORKSPACE_ROOT'] ??
      process.cwd()
  );
  const argCheck = normalizeOfficeArgs(args, workspaceRoot);
  if (argCheck.error) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: false,
            tool: spec.name,
            error: argCheck.error,
            failureKind: 'workspace_escape',
            retryable: false,
          }),
        },
      ],
    };
  }
  const safeArgs = argCheck.args ?? args;

  const controller = new AbortController();
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else
      options.signal.addEventListener('abort', () => controller.abort(), {
        once: true,
      });
  }
  const sessionId = 'office-mcp';
  const context = {
    sessionId,
    toolUseId: `${sessionId}:${normalized}`,
    abortController: controller,
    options: { cwd: workspaceRoot },
    getAppState: () => ({}),
    setAppState: () => {},
  } as never;

  try {
    const tool = await createLiriTool(spec.name);
    const result = (await tool.execute(safeArgs, context)) as {
      status?: string;
      success?: boolean;
      data?: unknown;
      output?: unknown;
      error?: unknown;
      errorOutput?: unknown;
      metadata?: { failureKind?: string };
    };
    const failed =
      result.status === 'failure' ||
      (result.status === undefined && result.success === false);
    if (failed) {
      const errorText =
        typeof result.error === 'string'
          ? result.error
          : typeof result.errorOutput === 'string'
            ? result.errorOutput
            : 'office tool execution failed';
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: false,
              tool: spec.name,
              error: errorText,
              failureKind: result.metadata?.failureKind ?? 'tool_failure',
              retryable: false,
            }),
          },
        ],
      };
    }
    const stripped = stripInlineBinary(result.data ?? null);
    const relocated = relocateArtifactsIntoWorkspace(stripped, workspaceRoot);
    const cleanData = relocated.data;
    const artifacts = [...new Set(collectArtifactPaths(cleanData))];
    let outputText: unknown = stripInlineBinary(result.output);
    if (typeof outputText === 'string') {
      let rewritten: string = outputText;
      for (const [from, to] of relocated.pathMap) {
        rewritten = rewritten.split(from).join(to);
      }
      outputText = rewritten;
    }
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: true,
            tool: spec.name,
            data: cleanData,
            ...(outputText !== undefined ? { output: outputText } : {}),
            artifacts,
          }),
        },
      ],
      structuredContent: {
        ok: true,
        tool: spec.name,
        artifacts,
      },
    };
  } catch (error) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: false,
            tool: spec.name,
            error: error instanceof Error ? error.message : String(error),
            failureKind: 'exception',
            retryable: false,
          }),
        },
      ],
    };
  }
}
