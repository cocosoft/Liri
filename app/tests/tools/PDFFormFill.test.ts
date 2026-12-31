import { beforeAll, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  fillPdfFormBuffer,
  getPdfFormFieldsBuffer,
} from '@openliri/infra/media/doc/pdfPageOperations';
import { applyPdfEditOperation } from '@openliri/office-pdf';

// 2 页 AcroForm 测试夹具：name/agree/choice/theme/locked/email + 第 2 页 page2
const FIXTURE_PATH = join(import.meta.dir, '../fixtures/pdf-form.pdf');

describe('PDF 表单填写（类型化字段）', () => {
  let fixture: Buffer;

  beforeAll(() => {
    fixture = readFileSync(FIXTURE_PATH);
  });

  it('支持文本、复选框、下拉字段并按类型读回', async () => {
    const filled = await fillPdfFormBuffer(fixture, {
      name: 'Alice',
      agree: true,
      choice: 'B',
      theme: 'Dark',
    });
    const fields = await getPdfFormFieldsBuffer(filled);
    const byName = Object.fromEntries(fields.map((f) => [f.name, f]));
    expect(byName.name?.value).toBe('Alice');
    expect(byName.agree?.value).toBe(true);
    expect(byName.choice?.value).toEqual(['B']);
    expect(byName.choice?.options).toEqual(['A', 'B']);
    expect(byName.theme?.value).toBe('Dark');
    expect(byName.theme?.options).toEqual(['Light', 'Dark']);
    expect(
      byName.theme?.widgets?.map((widget) => widget.option).sort(),
    ).toEqual(['Dark', 'Light']);
    expect(byName.name?.widgets?.[0]?.pageIndex).toBe(0);
    expect(byName.name?.widgets?.[0]?.width).toBeGreaterThan(0);
    expect(byName.name?.widgets?.[0]?.height).toBeGreaterThan(0);
    expect(byName.locked?.readOnly).toBe(true);
    expect(byName.locked?.value).toBe('RO');
    expect(byName.email?.required).toBe(true);
    expect(byName.page2?.widgets?.[0]?.pageIndex).toBe(1);
  });

  it('fill_form 的 referencePage 指向字段控件实际所在页', async () => {
    const result = await applyPdfEditOperation(fixture, {
      action: 'fill_form',
      fields: { page2: 'second page' },
    });
    expect(result.referencePage).toBe(2);
  });

  it('复选框 false 可取消勾选；不存在的字段明确失败', async () => {
    const unchecked = await fillPdfFormBuffer(fixture, { agree: false });
    const fields = await getPdfFormFieldsBuffer(unchecked);
    expect(fields.find((f) => f.name === 'agree')?.value).toBe(false);
    await expect(
      fillPdfFormBuffer(fixture, { missing: 'x' }),
    ).rejects.toThrow(/不存在字段/);
    await expect(
      fillPdfFormBuffer(fixture, { locked: 'changed' }),
    ).rejects.toThrow(/只读/);
    await expect(
      fillPdfFormBuffer(fixture, { name: 'Alice' }, true),
    ).rejects.toThrow(/必填表单字段未填写：email/);
    const flattened = await fillPdfFormBuffer(
      fixture,
      { name: 'Alice', email: 'alice@example.com' },
      true,
    );
    expect(flattened.length).toBeGreaterThan(0);
  });
});
