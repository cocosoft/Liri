/**
 * W4：mail-calendar-mcp resources / prompts 内容。
 */

export const MAIL_CALENDAR_MCP_RESOURCES = [
  {
    uri: 'mail-calendar://schema',
    name: 'Mail/Calendar tool schema',
    description:
      'Input/output examples for mail_send and calendar_* tools, including error contract.',
    mimeType: 'application/json',
  },
  {
    uri: 'mail-calendar://capabilities',
    name: 'Mail/Calendar capabilities and host contract',
    description:
      'Backend expectations, credential boundary, workspace root rules, and failure kinds.',
    mimeType: 'application/json',
  },
] as const;

export const MAIL_CALENDAR_MCP_PROMPTS = [
  {
    name: 'mail-triage',
    description:
      'Guided workflow for triaging a mail folder and drafting replies.',
    arguments: [
      {
        name: 'folder',
        description: 'Mail folder, e.g. INBOX',
        required: false,
      },
      { name: 'query', description: 'Optional search query', required: false },
    ],
  },
  {
    name: 'calendar-plan',
    description:
      'Guided workflow for listing a date range and planning events.',
    arguments: [
      {
        name: 'range',
        description: 'ISO date range or human range',
        required: false,
      },
    ],
  },
] as const;

export function readMailCalendarResource(uri: string): string | null {
  if (uri === 'mail-calendar://schema') {
    return JSON.stringify(
      {
        mail_send: {
          to: 'user@example.com',
          subject: 'Report',
          body: 'Hello',
          attachments: ['report.pdf'],
        },
        calendar_add: {
          summary: 'Review',
          start: '2026-12-31T10:00:00Z',
          end: '2026-12-31T11:00:00Z',
        },
        errors: {
          contract: {
            failureKind: 'string',
            retryable: 'boolean',
            backend: 'mcp',
          },
          kinds: [
            'invalid_args',
            'workspace_escape',
            'env_unavailable',
            'execution_failed',
          ],
        },
      },
      null,
      2
    );
  }
  if (uri === 'mail-calendar://capabilities') {
    return JSON.stringify(
      {
        tools: [
          'mail_send',
          'calendar_add',
          'calendar_list',
          'calendar_update',
          'calendar_delete',
        ],
        transports: ['stdio'],
        credentials:
          'Host injects credential store or scoped environment; never put secrets in tool schemas/manifests/logs.',
        workspaceRoot:
          'Attachments must remain inside host-approved workspace root; escapes return workspace_escape.',
        envUnavailable:
          'When backend adapter/credentials are missing, tool returns structured env_unavailable (no fake success).',
      },
      null,
      2
    );
  }
  return null;
}

export function buildMailCalendarPrompt(
  name: string,
  args: Record<string, string | undefined>
): string | null {
  if (name === 'mail-triage') {
    return [
      'Triage the requested mail folder using host-approved mail tools.',
      `Folder: ${args.folder ?? 'INBOX'}`,
      `Query: ${args.query ?? '(none)'}`,
      'Summarize actionable items, draft replies only when asked, and never inline credentials.',
    ].join('\n');
  }
  if (name === 'calendar-plan') {
    return [
      'List calendar events for the requested range and propose a conflict-free plan.',
      `Range: ${args.range ?? 'today'}`,
      'Return normalized ISO timestamps and event ids.',
    ].join('\n');
  }
  return null;
}
