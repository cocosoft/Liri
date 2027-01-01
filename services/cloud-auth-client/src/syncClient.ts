import type { CloudApiClient } from './api';
import { redactForCloudUpload, type SyncPreview } from './syncPreview';

export interface UploadSessionInput {
  title: string;
  workspaceId?: string;
  content: unknown;
  sessionId?: string;
  version?: number;
  idempotencyKey?: string;
}

export interface UploadSessionResult {
  session: Record<string, unknown>;
  preview: SyncPreview;
}

/**
 * 显式云同步助手：上传前必须由调用方传 confirm: true，数据先在本机脱敏，
 * 且更新已有云端会话必须携带 version（由服务端做冲突检测），撤回即删除云端副本。
 */
export class CloudSyncClient {
  constructor(private readonly api: CloudApiClient) {}

  preview(content: unknown): SyncPreview {
    return redactForCloudUpload(content);
  }

  async uploadSession(
    input: UploadSessionInput,
    options: { confirm: boolean }
  ): Promise<UploadSessionResult> {
    if (!options || options.confirm !== true) {
      throw new Error('explicit_confirmation_required');
    }
    const preview = redactForCloudUpload(input.content);
    const headers = input.idempotencyKey
      ? { 'idempotency-key': input.idempotencyKey }
      : undefined;
    if (input.sessionId) {
      if (input.version === undefined) {
        throw new Error('version_required');
      }
      const result = await this.api.request<{
        session: Record<string, unknown>;
      }>(`/v1/sessions/${input.sessionId}`, {
        method: 'PATCH',
        body: {
          title: input.title,
          content: preview.preview,
          version: input.version,
          ...(input.workspaceId !== undefined
            ? { workspace_id: input.workspaceId }
            : {}),
        },
        ...(headers ? { headers } : {}),
      });
      return { session: result.session, preview };
    }
    const result = await this.api.request<{
      session: Record<string, unknown>;
    }>('/v1/sessions', {
      method: 'POST',
      body: {
        title: input.title,
        content: preview.preview,
        ...(input.workspaceId !== undefined
          ? { workspace_id: input.workspaceId }
          : {}),
      },
      ...(headers ? { headers } : {}),
    });
    return { session: result.session, preview };
  }

  async withdrawSession(
    sessionId: string,
    options: { confirm: boolean }
  ): Promise<void> {
    if (!options || options.confirm !== true) {
      throw new Error('explicit_confirmation_required');
    }
    await this.api.request(`/v1/sessions/${sessionId}`, {
      method: 'DELETE',
    });
  }
}
