/**
 * Phase 2 T2-3：办公文档冒烟脚本回归。
 *
 * 守护：
 * - 核心步骤（generate/extract/validate）全部 PASS；
 * - 缺依赖的 render/export_pdf 记为 SKIP（无法验证），不得伪造成 PASS；
 * - 步骤失败只允许由真实 FAIL 表示（不允许吞错变 PASS）；
 * - 运行后恢复 LIRI_HOME，不污染用户目录。
 */
import { describe, expect, it } from 'bun:test';
import {
  formatOfficeSmokeReport,
  runOfficeSmoke,
} from '../../scripts/office-smoke';

describe('办公文档冒烟脚本（T2-3）', () => {
  it('生成→抽取→校验 PASS；渲染/导出缺依赖记为 SKIP 且不伪造 PASS', async () => {
    const beforeHome = process.env.LIRI_HOME;
    const result = await runOfficeSmoke();
    expect(process.env.LIRI_HOME).toBe(beforeHome);

    const byStep = new Map(result.steps.map((s) => [s.step, s]));
    for (const type of ['docx', 'xlsx', 'pptx']) {
      expect(byStep.get(`${type}.generate`)?.status).toBe('PASS');
      expect(byStep.get(`${type}.extract`)?.status).toBe('PASS');
      expect(byStep.get(`${type}.validate`)?.status).toBe('PASS');
      for (const optional of ['render', 'export_pdf']) {
        const step = byStep.get(`${type}.${optional}`);
        expect(step).toBeDefined();
        expect(['PASS', 'SKIP', 'FAIL']).toContain(step!.status);
        if (step!.status === 'SKIP') {
          expect(step!.detail).toContain('无法验证');
        }
      }
    }
    expect(result.failed).toBe(0);
    expect(result.passed + result.skipped + result.failed).toBe(
      result.steps.length
    );

    const report = formatOfficeSmokeReport(result);
    expect(report).toContain('[PASS] docx.generate');
    expect(report).toContain('SKIP = 环境缺依赖/无法验证，不计为 PASS');
  }, 120000);
});
