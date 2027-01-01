import { newId } from './crypto';
import type {
  EmailSender,
  EmailVerificationInput,
  InvitationEmailInput,
  PasswordResetInput,
} from './email';
import { decryptSecret, encryptSecret } from './secretBox';
import type { CloudAuthStore, EmailOutboxRecord } from './store';

type OutboxKind = 'invitation' | 'email_verification' | 'password_reset';

type OutboxPayload =
  | { kind: 'invitation'; input: InvitationEmailInput }
  | { kind: 'email_verification'; input: EmailVerificationInput }
  | { kind: 'password_reset'; input: PasswordResetInput };

export class OutboxEmailSender implements EmailSender {
  constructor(
    private readonly store: CloudAuthStore,
    private readonly dataKey: Buffer,
    private readonly now: () => number
  ) {}

  private enqueue(kind: OutboxKind, input: unknown): void {
    const now = this.now();
    const payloadEncrypted = encryptSecret(
      JSON.stringify({ kind, input }),
      this.dataKey
    );
    this.store.insertEmailOutbox({
      id: newId('mail'),
      payloadEncrypted,
      attempts: 0,
      nextAttemptAt: now,
      status: 'pending',
      lastError: null,
      createdAt: now,
      deliveredAt: null,
    });
  }

  async sendInvitation(input: InvitationEmailInput): Promise<void> {
    this.enqueue('invitation', input);
  }

  async sendEmailVerification(input: EmailVerificationInput): Promise<void> {
    this.enqueue('email_verification', input);
  }

  async sendPasswordReset(input: PasswordResetInput): Promise<void> {
    this.enqueue('password_reset', input);
  }
}

function safeError(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message.slice(0, 200);
  }
  return 'email_delivery_failed';
}

async function deliverPayload(
  payload: OutboxPayload,
  sender: EmailSender
): Promise<void> {
  if (payload.kind === 'invitation') {
    await sender.sendInvitation(payload.input);
    return;
  }
  if (payload.kind === 'email_verification') {
    if (!sender.sendEmailVerification) {
      throw new Error('email_sender_missing_verification');
    }
    await sender.sendEmailVerification(payload.input);
    return;
  }
  if (!sender.sendPasswordReset) {
    throw new Error('email_sender_missing_password_reset');
  }
  await sender.sendPasswordReset(payload.input);
}

export async function flushEmailOutbox(
  store: CloudAuthStore,
  dataKey: Buffer,
  sender: EmailSender,
  now: () => number,
  options: { limit?: number; maxAttempts?: number } = {}
): Promise<{ delivered: number; retried: number; failed: number }> {
  const limit = options.limit ?? 20;
  const maxAttempts = Math.max(1, options.maxAttempts ?? 5);
  const due: EmailOutboxRecord[] = store.listDueEmailOutbox(now(), limit);
  let delivered = 0;
  let retried = 0;
  let failed = 0;
  for (const record of due) {
    const current = now();
    try {
      const payload = JSON.parse(
        decryptSecret(record.payloadEncrypted, dataKey)
      ) as OutboxPayload;
      await deliverPayload(payload, sender);
      store.markEmailOutboxDelivered(record.id, now());
      delivered += 1;
    } catch (error) {
      const attempts = record.attempts + 1;
      const lastError = safeError(error);
      if (attempts >= maxAttempts) {
        store.markEmailOutboxFailed(record.id, attempts, lastError);
        failed += 1;
      } else {
        const delayMs = Math.min(
          60 * 60 * 1000,
          60 * 1000 * 2 ** (attempts - 1)
        );
        store.updateEmailOutboxRetry(
          record.id,
          attempts,
          current + delayMs,
          lastError
        );
        retried += 1;
      }
    }
  }
  return { delivered, retried, failed };
}
