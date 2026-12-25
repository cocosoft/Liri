import { http as apiHttp } from "./httpClient";
import { ENDPOINTS } from "./endpoints";
import { getOTelTracing } from "../monitoring/otel";

export const sessionAttachmentService = {
  /** 2026-12-25：线程级附件注册表 API（type + identityKey 幂等） */
  listSessionAttachments: (
    sessionId: string,
    opts?: { type?: string; limit?: number; cursor?: string },
  ): Promise<{
    items: Array<{
      type: string;
      identityKey: string;
      payload: Record<string, unknown>;
      createdAt: number;
      updatedAt: number;
    }>;
    total: number;
    nextCursor?: string;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:listSessionAttachments",
      async () => {
        const params: Record<string, string> = {};
        if (opts?.type) params.type = opts.type;
        if (opts?.limit !== undefined) params.limit = String(opts.limit);
        if (opts?.cursor) params.cursor = opts.cursor;
        const res = await apiHttp.get<{
          items: Array<{
            type: string;
            identityKey: string;
            payload: Record<string, unknown>;
            createdAt: number;
            updatedAt: number;
          }>;
          total: number;
          nextCursor?: string;
        }>(ENDPOINTS.session.sessionAttachments(sessionId), { params });
        if (!res.ok || !res.data) {
          throw new Error(res.error?.message || "读取会话附件失败");
        }
        return res.data;
      },
    );
  },

  upsertSessionAttachment: (
    sessionId: string,
    input: {
      type: string;
      identityKey: string;
      payload: Record<string, unknown>;
      expectedMetadataRevision?: number;
    },
  ): Promise<{
    attachment: {
      type: string;
      identityKey: string;
      payload: Record<string, unknown>;
      createdAt: number;
      updatedAt: number;
    };
    created: boolean;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:upsertSessionAttachment",
      async () => {
        const res = await apiHttp.put<{
          attachment: {
            type: string;
            identityKey: string;
            payload: Record<string, unknown>;
            createdAt: number;
            updatedAt: number;
          };
          created: boolean;
        }>(ENDPOINTS.session.sessionAttachments(sessionId), input);
        if (!res.ok || !res.data) {
          throw new Error(res.error?.message || "写入会话附件失败");
        }
        return res.data;
      },
    );
  },

  removeSessionAttachment: (
    sessionId: string,
    type: string,
    identityKey: string,
  ): Promise<{ removed: boolean }> => {
    return getOTelTracing().asyncWrap(
      "services:session:removeSessionAttachment",
      async () => {
        const res = await apiHttp.delete<{ removed: boolean }>(
          ENDPOINTS.session.sessionAttachment(sessionId, type, identityKey),
        );
        if (!res.ok || !res.data) {
          throw new Error(res.error?.message || "删除会话附件失败");
        }
        return res.data;
      },
    );
  },

  findSessionAttachmentOwners: (
    type: string,
    identityKey: string,
  ): Promise<{ sessionIds: string[] }> => {
    return getOTelTracing().asyncWrap(
      "services:session:findSessionAttachmentOwners",
      async () => {
        const res = await apiHttp.get<{ sessionIds: string[] }>(
          ENDPOINTS.session.sessionAttachmentOwners,
          { params: { type, identityKey } },
        );
        if (!res.ok || !res.data) {
          throw new Error(res.error?.message || "查询附件所属会话失败");
        }
        return res.data;
      },
    );
  },
};
