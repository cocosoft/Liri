/**
 * office-mcp 的 resources / prompts 内容（T3）。
 *
 * 完整用法与文档结构放在 resources/prompts，不塞进 tool description，控制模型 schema 预算。
 */

export const OFFICE_MCP_RESOURCES = [
  {
    uri: 'office://schema/document',
    name: 'Office document structure',
    description:
      'Minimal JSON structure examples for doc_generate/office_edit input and output.',
    mimeType: 'application/json',
  },
  {
    uri: 'office://templates/builtin',
    name: 'Built-in office templates',
    description:
      'Built-in template ids (weekly-report/meeting-minutes/tech-design/prd) and placeholders.',
    mimeType: 'application/json',
  },
  {
    uri: 'office://capabilities',
    name: 'Office capabilities and artifact contract',
    description:
      'Capability matrix, artifact path convention, and optional sidecar requirements.',
    mimeType: 'application/json',
  },
] as const;

export const OFFICE_MCP_PROMPTS = [
  {
    name: 'office-edit',
    description: 'Guided workflow for editing an existing Office document.',
    arguments: [
      {
        name: 'file_path',
        description: 'Existing document path',
        required: true,
      },
      {
        name: 'instructions',
        description: 'Edit instructions',
        required: true,
      },
    ],
  },
  {
    name: 'office-render',
    description:
      'Guided workflow for rendering an Office/PDF document to pages.',
    arguments: [
      { name: 'file_path', description: 'Document path', required: true },
      { name: 'pages', description: 'Page range, e.g. 1-3', required: false },
    ],
  },
] as const;

export function readOfficeResource(uri: string): string | null {
  switch (uri) {
    case 'office://schema/document':
      return JSON.stringify(
        {
          doc_generate: {
            title: 'Quarterly report',
            content: '# Summary\n...',
            type: 'docx',
          },
          office_edit: {
            file_path: '/workspace/report.docx',
            op: 'replace-text',
            path: '/body/p[1]',
            props: { text: 'New text' },
            output_path: '/workspace/report-edited.docx',
          },
          artifact: {
            contract:
              'write artifact to workspace path; return path/mime/size, no base64',
          },
        },
        null,
        2
      );
    case 'office://templates/builtin':
      return JSON.stringify(
        {
          templates: ['weekly-report', 'meeting-minutes', 'tech-design', 'prd'],
          placeholders: ['{{title}}', '{{author}}', '{{date}}', '{{content}}'],
        },
        null,
        2
      );
    case 'office://capabilities':
      return JSON.stringify(
        {
          tools: [
            'doc_generate',
            'office_edit',
            'pdf',
            'file_convert',
            'document_render',
          ],
          optionalSidecars: ['officecli', 'libreoffice', 'pdfjs-dist'],
          permissions:
            'Host decides approval/sandbox/workspace root; MCP server never grants permissions.',
          artifactPath:
            'Outputs are written to host-approved workspace paths and returned as path references.',
        },
        null,
        2
      );
    default:
      return null;
  }
}

export function buildOfficePrompt(
  name: string,
  args: Record<string, string | undefined>
): string | null {
  const filePath = args.file_path ?? '<file_path>';
  if (name === 'office-edit') {
    return [
      'Use the office_edit tool to edit an existing Office document.',
      `File: ${filePath}`,
      `Instructions: ${args.instructions ?? '<instructions>'}`,
      'Prefer op=query/help first when the document structure is unknown.',
      'Write the result to a workspace path and report the artifact path; never inline base64.',
    ].join('\n');
  }
  if (name === 'office-render') {
    return [
      'Use the document_render tool to render pages to workspace files.',
      `File: ${filePath}`,
      `Pages: ${args.pages ?? 'all'}`,
      'Return rendered file paths and page metadata; never inline base64.',
    ].join('\n');
  }
  return null;
}
