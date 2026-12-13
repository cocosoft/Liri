/**
 * 诊断包服务（T3，2026-12-14）
 *
 * 后端单源：`app/src/runtime/diagnostics.ts`（`GET /v1/diagnostics`、`POST /v1/diagnostics/export`）。
 * 导出只在本地落盘，不上传；返回的是用户机器上的绝对路径。
 */
import { http } from "./httpClient";
import { ENDPOINTS } from "./endpoints";
import type { ApiResponse } from "../types/system";

export interface DiagnosticsBundle {
  appVersion: string;
  buildCommit: string;
  runtime: {
    platform: string;
    arch: string;
    nodeVersion: string;
    bunVersion: string;
  };
  memorySchemaVersion: { current: number; observed: number | null };
  migrationState: string;
  lastError: { time: string; code: string; message: string } | null;
  lastBackupPath: string | null;
  updater: string;
  featureFlags: Record<string, boolean>;
}

export const diagnosticsService = {
  /** 收集诊断 JSON（不落盘） */
  collect(): Promise<ApiResponse<DiagnosticsBundle>> {
    return http.get<DiagnosticsBundle>(ENDPOINTS.diagnostics.base);
  },

  /** 导出诊断 zip，返回本地绝对路径 */
  async exportZip(): Promise<string> {
    const res = await http.post<{ path: string }>(
      ENDPOINTS.diagnostics.exportZip,
    );
    if (!res.ok || !res.data?.path) {
      throw new Error(res.error?.message ?? "导出诊断包失败");
    }
    return res.data.path;
  },
};
