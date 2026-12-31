import { describe, expect, it } from 'bun:test';
import { parseWindowsIntegrityBatchScanOutput } from '@openliri/tool-runtime/bash/windowsIntegrityBatchScan';

const enc = (p: string) => Buffer.from(p, 'utf8').toString('base64');

describe('Windows 完整性批量扫描输出解析', () => {
  it('解析 LOW/ERR 路径并忽略噪声与损坏行', () => {
    const stdout = [
      `LOW\t${enc('C:\\repo\\a.ts')}`,
      `ERR\t${enc('C:\\repo\\broken.ts')}`,
      'noise line',
      'LOW\t',
      `LOW\t${enc('C:\\repo\\b.ts')}`,
    ].join('\r\n');
    expect(parseWindowsIntegrityBatchScanOutput(stdout)).toEqual({
      low: ['C:\\repo\\a.ts', 'C:\\repo\\b.ts'],
      unreadable: ['C:\\repo\\broken.ts'],
    });
  });

  it('空输出返回空结果', () => {
    expect(parseWindowsIntegrityBatchScanOutput('')).toEqual({
      low: [],
      unreadable: [],
    });
  });
});
