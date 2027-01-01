/**
 * Office 共享草稿编辑会话 API（Phase 1A）。
 * 端点：/v1/doc/edit-sessions*；失败统一返回 { ok:false, error, code }（不抛异常，沿用 httpClient 约定）。
 */
import { http } from "./httpClient";
import { ENDPOINTS } from "./endpoints";
import type {
  OfficeEditCommitOptions,
  OfficeEditCommitResult,
  OfficeEditOperationResult,
  OfficeEditSession,
  OfficePdfFormField,
  OfficePdfOverlayInfo,
} from "../types/office";

export type EditSessionApiResult<T> =
  | ({ ok: true } & T)
  | { ok: false; error: string; code?: string };

interface Envelope {
  success?: boolean;
  session?: OfficeEditSession;
  result?: OfficeEditOperationResult;
  commit?: OfficeEditCommitResult;
  fields?: OfficePdfFormField[];
  overlays?: OfficePdfOverlayInfo[];
  error?: { code?: string; message?: string } | string;
  message?: string;
}

interface HttpResponseLike {
  ok?: boolean;
  data?: Envelope;
  error?: {
    code?: string | number;
    message?: string;
    /** httpClient 对非 2xx 响应保留的原始结构化错误体 */
    payload?: { error?: { code?: string; message?: string } | string };
  };
}

function failureFrom(res: HttpResponseLike | undefined): {
  ok: false;
  error: string;
  code?: string;
} {
  const nested = res?.data?.error;
  const payloadError = res?.error?.payload?.error;
  const rawError =
    typeof nested === "string"
      ? { message: nested }
      : (nested ??
        (payloadError && typeof payloadError === "object"
          ? payloadError
          : res?.error ?? undefined));
  const code =
    rawError &&
    typeof rawError === "object" &&
    "code" in rawError &&
    typeof rawError.code === "string"
      ? rawError.code
      : undefined;
  return {
    ok: false,
    error: rawError?.message ?? res?.data?.message ?? "编辑草稿操作失败",
    ...(code ? { code } : {}),
  };
}

function unwrap<K extends keyof Envelope>(
  res: HttpResponseLike | undefined,
  key: K
): { ok: true; [k: string]: unknown } | { ok: false; error: string; code?: string } {
  if (res?.ok === false) return failureFrom(res);
  if (!res?.data || res.data.success === false) return failureFrom(res);
  return { ok: true, [key]: res.data[key] };
}

export interface ApplyEditOperationInput {
  origin: "user" | "ai";
  operation: Record<string, unknown>;
  expectedRevision: number;
  anchor?: Record<string, unknown>;
  sourceToolUseId?: string;
}

export const officeEditSessionApi = {
  create: async (
    file: string,
  ): Promise<EditSessionApiResult<{ session: OfficeEditSession }>> => {
    const res = (await http.post<Envelope>(
      ENDPOINTS.doc.editSessions,
      { file },
    )) as unknown as HttpResponseLike;
    const parsed = unwrap(res, "session") as
      | { ok: true; session?: OfficeEditSession }
      | { ok: false; error: string; code?: string };
    if (!parsed.ok) return parsed;
    if (!parsed.session) {
      return { ok: false, error: "创建编辑会话响应缺少 session" };
    }
    return { ok: true, session: parsed.session };
  },

  get: async (
    id: string,
  ): Promise<EditSessionApiResult<{ session: OfficeEditSession }>> => {
    const res = (await http.get<Envelope>(
      ENDPOINTS.doc.editSession(id),
    )) as unknown as HttpResponseLike;
    const parsed = unwrap(res, "session") as
      | { ok: true; session?: OfficeEditSession }
      | { ok: false; error: string; code?: string };
    if (!parsed.ok) return parsed;
    if (!parsed.session) {
      return { ok: false, error: "读取编辑会话响应缺少 session" };
    }
    return { ok: true, session: parsed.session };
  },

  applyOperation: async (
    id: string,
    input: ApplyEditOperationInput,
  ): Promise<EditSessionApiResult<{ result: OfficeEditOperationResult }>> => {
    const res = (await http.post<Envelope>(
      ENDPOINTS.doc.editSessionOperations(id),
      input,
    )) as unknown as HttpResponseLike;
    const parsed = unwrap(res, "result") as
      | { ok: true; result?: OfficeEditOperationResult }
      | { ok: false; error: string; code?: string };
    if (!parsed.ok) return parsed;
    if (!parsed.result) {
      return { ok: false, error: "编辑草稿响应缺少 result" };
    }
    return { ok: true, result: parsed.result };
  },

  undo: async (
    id: string,
    expectedRevision: number,
  ): Promise<EditSessionApiResult<{ result: OfficeEditOperationResult }>> => {
    const res = (await http.post<Envelope>(
      ENDPOINTS.doc.editSessionUndo(id),
      { expectedRevision },
    )) as unknown as HttpResponseLike;
    const parsed = unwrap(res, "result") as
      | { ok: true; result?: OfficeEditOperationResult }
      | { ok: false; error: string; code?: string };
    if (!parsed.ok) return parsed;
    if (!parsed.result) {
      return { ok: false, error: "撤销草稿响应缺少 result" };
    }
    return { ok: true, result: parsed.result };
  },

  redo: async (
    id: string,
    expectedRevision: number,
  ): Promise<EditSessionApiResult<{ result: OfficeEditOperationResult }>> => {
    const res = (await http.post<Envelope>(
      ENDPOINTS.doc.editSessionRedo(id),
      { expectedRevision },
    )) as unknown as HttpResponseLike;
    const parsed = unwrap(res, "result") as
      | { ok: true; result?: OfficeEditOperationResult }
      | { ok: false; error: string; code?: string };
    if (!parsed.ok) return parsed;
    if (!parsed.result) {
      return { ok: false, error: "重做草稿响应缺少 result" };
    }
    return { ok: true, result: parsed.result };
  },

  rebase: async (
    id: string,
  ): Promise<EditSessionApiResult<{ session: OfficeEditSession }>> => {
    const res = (await http.post<Envelope>(
      ENDPOINTS.doc.editSessionRebase(id),
      {},
    )) as unknown as HttpResponseLike;
    const parsed = unwrap(res, "session") as
      | { ok: true; session?: OfficeEditSession }
      | { ok: false; error: string; code?: string };
    if (!parsed.ok) return parsed;
    if (!parsed.session) {
      return { ok: false, error: "重建编辑会话响应缺少 session" };
    }
    return { ok: true, session: parsed.session };
  },

  overlays: async (
    id: string,
  ): Promise<EditSessionApiResult<{ overlays: OfficePdfOverlayInfo[] }>> => {
    const res = (await http.get<Envelope>(
      ENDPOINTS.doc.editSessionOverlays(id),
    )) as unknown as HttpResponseLike;
    const parsed = unwrap(res, "overlays") as
      | { ok: true; overlays?: OfficePdfOverlayInfo[] }
      | { ok: false; error: string; code?: string };
    if (!parsed.ok) return parsed;
    return { ok: true, overlays: parsed.overlays ?? [] };
  },

  formFields: async (
    id: string,
  ): Promise<EditSessionApiResult<{ fields: OfficePdfFormField[] }>> => {
    const res = (await http.get<Envelope>(
      ENDPOINTS.doc.editSessionFormFields(id),
    )) as unknown as HttpResponseLike;
    const parsed = unwrap(res, "fields") as
      | { ok: true; fields?: OfficePdfFormField[] }
      | { ok: false; error: string; code?: string };
    if (!parsed.ok) return parsed;
    return { ok: true, fields: parsed.fields ?? [] };
  },

  formFieldsByPath: async (
    filePath: string,
  ): Promise<EditSessionApiResult<{ fields: OfficePdfFormField[] }>> => {
    const res = (await http.get<Envelope>(
      ENDPOINTS.doc.pdfFormFieldsByPath(filePath),
    )) as unknown as HttpResponseLike;
    const parsed = unwrap(res, "fields") as
      | { ok: true; fields?: OfficePdfFormField[] }
      | { ok: false; error: string; code?: string };
    if (!parsed.ok) return parsed;
    return { ok: true, fields: parsed.fields ?? [] };
  },

  commit: async (
    id: string,
    expectedRevision: number,
    options?: OfficeEditCommitOptions,
  ): Promise<EditSessionApiResult<{ commit: OfficeEditCommitResult }>> => {
    const body: Record<string, unknown> = { expectedRevision };
    if (options?.mode) body.mode = options.mode;
    if (options?.filename?.trim()) body.filename = options.filename.trim();
    const res = (await http.post<Envelope>(
      ENDPOINTS.doc.editSessionCommit(id),
      body,
    )) as unknown as HttpResponseLike;
    const parsed = unwrap(res, "commit") as
      | { ok: true; commit?: OfficeEditCommitResult }
      | { ok: false; error: string; code?: string };
    if (!parsed.ok) return parsed;
    if (!parsed.commit) {
      return { ok: false, error: "发布草稿响应缺少 commit" };
    }
    return { ok: true, commit: parsed.commit };
  },

  discard: async (
    id: string,
  ): Promise<EditSessionApiResult<Record<string, never>>> => {
    const res = (await http.post<Envelope>(
      ENDPOINTS.doc.editSessionDiscard(id),
      {},
    )) as unknown as HttpResponseLike;
    const parsed = unwrap(res, "success");
    if (!parsed.ok) return parsed;
    return { ok: true } as EditSessionApiResult<Record<string, never>>;
  },
};
