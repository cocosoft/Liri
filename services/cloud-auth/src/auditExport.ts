import type {
  AuditEventExport,
  AuditEventWithSeq,
  CloudAuthStore,
} from './store';

export type AuditExportSender = (
  events: AuditEventExport[]
) => Promise<void>;

export interface AuditExportResult {
  exported: number;
  lastSeq: number | null;
}

export async function exportAuditBatch(
  store: CloudAuthStore,
  sender: AuditExportSender,
  options: { limit?: number; now?: () => number } = {}
): Promise<AuditExportResult> {
  const state = store.getAuditExportState();
  const lastSeq = state?.lastSeq ?? 0;
  const rows = store.listAuditEventsAfterSeq(
    lastSeq,
    options.limit ?? 200
  );
  if (rows.length === 0) {
    return {
      exported: 0,
      lastSeq: state?.lastSeq ?? null,
    };
  }
  const events: AuditEventExport[] = rows.map(
    ({ seq: _seq, ...event }) => event
  );
  await sender(events);
  const last = rows[rows.length - 1] as AuditEventWithSeq;
  store.setAuditExportState(last.seq, (options.now ?? Date.now)());
  return { exported: rows.length, lastSeq: last.seq };
}

export async function sendAuditExportWebhook(
  url: string,
  token: string | undefined,
  events: AuditEventExport[],
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 5_000
): Promise<void> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
  };
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        type: 'audit.export',
        events,
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error('audit_export_webhook_failed');
    }
  } finally {
    clearTimeout(timer);
  }
}
