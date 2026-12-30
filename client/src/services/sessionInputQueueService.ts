import { http as apiHttp } from "./httpClient";
import { extractApiErrorMessage } from "./httpUtils";
import { ENDPOINTS } from "./endpoints";
import { getOTelTracing } from "../monitoring/otel";
import i18n from "../i18n";

export const sessionInputQueueService = {
  getInputQueue: (
    sessionId: string,
  ): Promise<{
    items: Array<{
      inputId: string;
      text: string;
      source: string;
      status: string;
      createdAt: number;
    }>;
    eventRevision?: string;
    queueRevision?: string;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:inputQueue",
      async () => {
        const res = await apiHttp.get<{
          items: Array<{
            inputId: string;
            text: string;
            source: string;
            status: string;
            createdAt: number;
          }>;
          eventRevision?: string;
          queueRevision?: string;
        }>(ENDPOINTS.session.inputQueue(sessionId));
        if (!res.ok || !res.data) {
          throw new Error(
            extractApiErrorMessage(
              res.error,
              i18n.t("chat.sessionInputQueueFailed"),
            ),
          );
        }
        return res.data;
      },
    );
  },

  /** 2026-12-25：编辑 queued 输入 */
  updateInputQueueItem: (
    sessionId: string,
    inputId: string,
    text: string,
  ): Promise<{
    ok: boolean;
    sessionId: string;
    inputId: string;
    text: string;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:inputQueueUpdate",
      async () => {
        const res = await apiHttp.patch<{
          ok: boolean;
          sessionId: string;
          inputId: string;
          text: string;
        }>(ENDPOINTS.session.inputQueueItem(sessionId, inputId), { text });
        if (!res.ok || !res.data) {
          throw new Error(res.error?.message || "编辑队列输入失败");
        }
        return res.data;
      },
    );
  },

  /** 2026-12-25：重排 queued 输入 */
  reorderInputQueue: (
    sessionId: string,
    inputIds: string[],
  ): Promise<{ ok: boolean; sessionId: string; inputIds: string[] }> => {
    return getOTelTracing().asyncWrap(
      "services:session:inputQueueReorder",
      async () => {
        const res = await apiHttp.post<{
          ok: boolean;
          sessionId: string;
          inputIds: string[];
        }>(ENDPOINTS.session.inputQueueReorder(sessionId), { inputIds });
        if (!res.ok || !res.data) {
          throw new Error(res.error?.message || "重排队列输入失败");
        }
        return res.data;
      },
    );
  },

  /** 2026-12-25：提前开始 queued 输入 */
  startInputQueueItem: (
    sessionId: string,
    inputId: string,
  ): Promise<{
    ok: boolean;
    sessionId: string;
    inputId: string;
    started: boolean;
    promoted: boolean;
  }> => {
    return getOTelTracing().asyncWrap(
      "services:session:inputQueueStart",
      async () => {
        const res = await apiHttp.post<{
          ok: boolean;
          sessionId: string;
          inputId: string;
          started: boolean;
          promoted: boolean;
        }>(ENDPOINTS.session.inputQueueStart(sessionId, inputId));
        if (!res.ok || !res.data) {
          throw new Error(res.error?.message || "开始队列输入失败");
        }
        return res.data;
      },
    );
  },

  cancelQueuedInput: (
    sessionId: string,
    inputId: string,
  ): Promise<{ ok: boolean }> => {
    return getOTelTracing().asyncWrap(
      "services:session:cancelInput",
      async () => {
        const res = await apiHttp.delete<{ ok: boolean }>(
          ENDPOINTS.session.steerCancel(sessionId, inputId),
        );
        if (!res.ok)
          throw new Error(
            extractApiErrorMessage(
              res.error,
              i18n.t("chat.sessionCancelQueuedInputFailed"),
            ),
          );
        return res.data ?? { ok: true };
      },
    );
  },
};
