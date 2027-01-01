export interface InvitationEmailInput {
  to: string;
  tenantName: string;
  inviterName: string;
  role: string;
  token: string;
  expiresAt: number;
}

export interface EmailVerificationInput {
  to: string;
  name: string;
  token: string;
  expiresAt: number;
}

export interface PasswordResetInput {
  to: string;
  name: string;
  token: string;
  expiresAt: number;
}

export interface EmailSender {
  sendInvitation(input: InvitationEmailInput): Promise<void>;
  sendEmailVerification?(input: EmailVerificationInput): Promise<void>;
  sendPasswordReset?(input: PasswordResetInput): Promise<void>;
}

export class WebhookEmailSender implements EmailSender {
  constructor(
    private readonly webhookUrl: string,
    private readonly bearerToken?: string
  ) {}

  private async post(payload: Record<string, unknown>): Promise<void> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(this.webhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.bearerToken
            ? { authorization: `Bearer ${this.bearerToken}` }
            : {}),
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`email_webhook_failed:${response.status}`);
      }
    } finally {
      clearTimeout(timeout);
    }
  }

  async sendInvitation(input: InvitationEmailInput): Promise<void> {
    await this.post({ type: 'invitation', ...input });
  }

  async sendEmailVerification(input: EmailVerificationInput): Promise<void> {
    await this.post({ type: 'email_verification', ...input });
  }

  async sendPasswordReset(input: PasswordResetInput): Promise<void> {
    await this.post({ type: 'password_reset', ...input });
  }
}
