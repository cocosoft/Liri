export interface OutboxFailureAlert {
  type: 'email_outbox.failed';
  failedCount: number;
  timestamp: number;
}

export async function sendWebhookAlert(
  url: string,
  payload: OutboxFailureAlert,
  options: {
    token?: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  } = {}
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (options.token) {
    headers.authorization = `Bearer ${options.token}`;
  }
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? 5_000
  );
  try {
    await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}
