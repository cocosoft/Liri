// MIT License
// Copyright (c) 2026 190615273@qq.com

import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import {
  assertXlsxPreviewSize,
  parseXlsxForPreview,
  XLSX_MAX_BYTES,
  XlsxParseError,
} from "../xlsxParseClient";

describe("xlsxParseClient（大小上限与解析调度）", () => {
  it("超过 16 MiB 的文件在解析前被拦截", () => {
    expect(() => assertXlsxPreviewSize(XLSX_MAX_BYTES)).not.toThrow();
    try {
      assertXlsxPreviewSize(XLSX_MAX_BYTES + 1);
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(XlsxParseError);
      expect((err as XlsxParseError).kind).toBe("too-large");
    }
  });

  it("无 Worker 环境下降级主线程解析并返回 sheets + unsupported", async () => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([["明细", 5]]),
      "汇总",
    );
    const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
    const result = await parseXlsxForPreview(buf);
    expect(result.sheets[0]?.name).toBe("汇总");
    expect(result.sheets[0]?.cells["0:0"]?.text).toBe("明细");
    expect(result.unsupported.conditionalFormatting).toBe(false);
  });

  it("超大缓冲区直接拒绝（不进入解析）", async () => {
    const huge = new ArrayBuffer(XLSX_MAX_BYTES + 1);
    await expect(parseXlsxForPreview(huge)).rejects.toMatchObject({
      kind: "too-large",
    });
  });
});
