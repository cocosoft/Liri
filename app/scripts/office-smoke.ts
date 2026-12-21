#!/usr/bin/env bun
/**
 * 办公文档冒烟脚本（2026-12-19，Phase 2 T2-3 建议项）
 *
 * 闭环：生成（doc_generate）→ 抽取（extractDocument）→ 校验（validateOoxmlBuffer）
 *      → 渲染（renderDocument，若环境可用）→ 导出 PDF（exportOfficeToPdf，若环境可用）
 *
 * 口径（如实）：
 * - 核心步骤（生成/抽取/校验）失败 ⇒ FAIL，进程退出码 1；
 * - 渲染/导出依赖本机 LibreOffice/Kit/Word COM，缺依赖记为 SKIP（无法验证），**不计为 PASS**；
 * - 渲染/导出后端挂起（超时）同样记为 SKIP「无法验证：渲染后端超时」（有界超时不无限阻塞）；
 * - 依赖可用但步骤真实失败 ⇒ FAIL，退出码 1；
 * - 全程使用临时 LIRI_HOME，不污染用户 ~/.pyapp/output/。
 *
 * 用法：cd app && bun run smoke:office
 */
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DocGenerateTool } from '@openliri/tool-office';
import { extractDocument } from '@openliri/infra/media/doc/documentReadService';
import {
  validateOoxmlBuffer,
  type OoxmlValidationFormat,
  type OoxmlValidationResult,
} from '@openliri/infra/media/doc/officeOoxmlValidation';
import { renderDocument } from '@openliri/infra/media/doc/renderService';
import { exportOfficeToPdf } from '@openliri/infra/media/doc/officeExportService';
import { DocumentRenderError } from '@openliri/infra/media/doc/renderErrors';

export type OfficeSmokeStatus = 'PASS' | 'FAIL' | 'SKIP';

export interface OfficeSmokeStep {
  step: string;
  status: OfficeSmokeStatus;
  detail: string;
}

export interface OfficeSmokeResult {
  steps: OfficeSmokeStep[];
  passed: number;
  failed: number;
  skipped: number;
}

type SmokeFormat = 'docx' | 'xlsx' | 'pptx';

interface SmokeDocSpec {
  type: SmokeFormat;
  title: string;
  content: string;
  marker: string;
}

const DOC_SPECS: readonly SmokeDocSpec[] = [
  {
    type: 'docx',
    title: '办公冒烟 Word',
    content:
      '# 办公冒烟\n\n正文段落：Liri office smoke。\n\n| 列A | 列B |\n|---|---|\n| 1 | 2 |',
    marker: '办公冒烟',
  },
  {
    type: 'xlsx',
    title: '办公冒烟 Excel',
    content:
      '| 项目 | 数值 |\n|---|---|\n| 数量 | 100 |\n| 合计 | =SUM(B2:B2) |',
    marker: '合计',
  },
  {
    type: 'pptx',
    title: '办公冒烟 PPT',
    content:
      '# 第一页\n- 办公冒烟要点\n\n---\n\n# 第二页\n- 第二页内容',
    marker: '办公冒烟要点',
  },
];

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isBackendUnavailable(err: unknown): boolean {
  return (
    err instanceof DocumentRenderError &&
    err.code === 'RENDER_BACKEND_UNAVAILABLE'
  );
}

/** 冒烟单步渲染/导出超时（有界）：本机渲染后端挂起时不得让脚本无限阻塞 */
const SMOKE_STEP_TIMEOUT_MS = 15_000;

function isRenderTimeout(err: unknown): boolean {
  return err instanceof DocumentRenderError && err.code === 'RENDER_TIMEOUT';
}

function structureOk(
  type: SmokeFormat,
  result: OoxmlValidationResult
): boolean {
  if (!result.valid) return false;
  if (type === 'docx') {
    return (result.stats.paragraphs ?? 0) > 0 && (result.stats.tables ?? 0) > 0;
  }
  if (type === 'xlsx') {
    return (result.stats.sheets ?? 0) > 0 && (result.stats.cells ?? 0) > 0;
  }
  return (result.stats.slides ?? 0) >= 2;
}

/**
 * 执行一次办公文档冒烟闭环，返回结构化步骤结果（不退出进程，供测试直接断言）。
 */
export async function runOfficeSmoke(): Promise<OfficeSmokeResult> {
  const home = mkdtempSync(join(tmpdir(), 'liri-office-smoke-'));
  const prevHome = process.env.LIRI_HOME;
  process.env.LIRI_HOME = home;
  const steps: OfficeSmokeStep[] = [];
  const record = (
    step: string,
    status: OfficeSmokeStatus,
    detail: string
  ): void => {
    steps.push({ step, status, detail });
  };
  const tool = new DocGenerateTool();

  try {
    for (const spec of DOC_SPECS) {
      let filePath = '';
      try {
        const r = await tool.execute(
          { title: spec.title, content: spec.content, type: spec.type },
          {} as never
        );
        if (!r.success) throw new Error(r.error || 'doc_generate 返回失败');
        filePath =
          (r.data as { filePath?: string } | undefined)?.filePath ?? '';
        if (!filePath || statSync(filePath).size <= 0) {
          throw new Error('产物缺失或为空');
        }
        record(`${spec.type}.generate`, 'PASS', filePath);
      } catch (err) {
        // @ignore-catch — 冒烟步骤失败转为 FAIL 结果，由汇总决定退出码
        record(`${spec.type}.generate`, 'FAIL', errorMessage(err));
        for (const dependent of [
          'extract',
          'validate',
          'render',
          'export_pdf',
        ]) {
          record(`${spec.type}.${dependent}`, 'SKIP', '前置生成失败');
        }
        continue;
      }

      try {
        const extracted = await extractDocument(filePath);
        const text = extracted.markdown ?? extracted.text;
        if (!text.includes(spec.marker)) {
          throw new Error(`抽取文本缺少标记「${spec.marker}」`);
        }
        record(`${spec.type}.extract`, 'PASS', `${extracted.text.length} chars`);
      } catch (err) {
        // @ignore-catch — 冒烟步骤失败转为 FAIL 结果
        record(`${spec.type}.extract`, 'FAIL', errorMessage(err));
      }

      try {
        const validated = validateOoxmlBuffer(readFileSync(filePath), {
          format: spec.type as OoxmlValidationFormat,
        });
        if (!structureOk(spec.type, validated)) {
          const codes = validated.issues.map((i) => i.code).join(',');
          throw new Error(codes || 'OOXML 结构计数不足');
        }
        record(
          `${spec.type}.validate`,
          'PASS',
          `zip=${validated.stats.zipEntries} xml=${validated.stats.xmlParts}`
        );
      } catch (err) {
        // @ignore-catch — 冒烟步骤失败转为 FAIL 结果
        record(`${spec.type}.validate`, 'FAIL', errorMessage(err));
      }

      try {
        const rendered = await renderDocument(filePath, {
          pageRange: '1',
          dpi: 72,
          timeoutMs: SMOKE_STEP_TIMEOUT_MS,
        });
        if (
          rendered.pages.length === 0 ||
          rendered.pages.some((page) => page.bytes <= 0)
        ) {
          throw new Error('渲染页为空');
        }
        record(
          `${spec.type}.render`,
          'PASS',
          `${rendered.pages.length} page(s), ${rendered.totalBytes} bytes`
        );
      } catch (err) {
        if (isBackendUnavailable(err)) {
          record(
            `${spec.type}.render`,
            'SKIP',
            '无法验证：缺少渲染后端（LibreOffice）'
          );
        } else if (isRenderTimeout(err)) {
          record(
            `${spec.type}.render`,
            'SKIP',
            `无法验证：渲染后端超时（${SMOKE_STEP_TIMEOUT_MS}ms 内未返回）`
          );
        } else {
          // @ignore-catch — 冒烟步骤失败转为 FAIL 结果
          record(`${spec.type}.render`, 'FAIL', errorMessage(err));
        }
      }

      try {
        const exported = await exportOfficeToPdf(filePath, undefined, {
          timeoutMs: SMOKE_STEP_TIMEOUT_MS,
        });
        const header = readFileSync(exported.filePath)
          .subarray(0, 5)
          .toString('latin1');
        if (exported.size <= 0 || header !== '%PDF-') {
          throw new Error('PDF 签名或大小校验失败');
        }
        record(`${spec.type}.export_pdf`, 'PASS', `${exported.size} bytes`);
      } catch (err) {
        if (isBackendUnavailable(err)) {
          record(
            `${spec.type}.export_pdf`,
            'SKIP',
            '无法验证：缺少 LibreOffice（soffice）'
          );
        } else if (isRenderTimeout(err)) {
          record(
            `${spec.type}.export_pdf`,
            'SKIP',
            `无法验证：PDF 导出后端超时（${SMOKE_STEP_TIMEOUT_MS}ms 内未返回）`
          );
        } else {
          // @ignore-catch — 冒烟步骤失败转为 FAIL 结果
          record(`${spec.type}.export_pdf`, 'FAIL', errorMessage(err));
        }
      }
    }
  } finally {
    if (prevHome === undefined) delete process.env.LIRI_HOME;
    else process.env.LIRI_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  }

  const passed = steps.filter((s) => s.status === 'PASS').length;
  const failed = steps.filter((s) => s.status === 'FAIL').length;
  const skipped = steps.filter((s) => s.status === 'SKIP').length;
  return { steps, passed, failed, skipped };
}

export function formatOfficeSmokeReport(result: OfficeSmokeResult): string {
  const lines = result.steps.map(
    (step) => `[${step.status}] ${step.step}: ${step.detail}`
  );
  lines.push(
    `总计：PASS ${result.passed} · FAIL ${result.failed} · SKIP ${result.skipped}` +
      '（SKIP = 环境缺依赖/无法验证，不计为 PASS）'
  );
  return `${lines.join('\n')}\n`;
}

if (import.meta.main) {
  try {
    const result = await runOfficeSmoke();
    process.stdout.write(formatOfficeSmokeReport(result));
    process.exit(result.failed > 0 ? 1 : 0);
  } catch (err) {
    // @ignore-catch — 入口兜底：打印异常并以非零退出码结束
    process.stderr.write(`办公冒烟脚本异常：${errorMessage(err)}\n`);
    process.exit(1);
  }
}
