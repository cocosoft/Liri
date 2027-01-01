import { afterEach, describe, expect, test } from 'bun:test';
import {
  getClientMemorySample,
  resetClientMemorySampleForTest,
} from '../../src/infrastructure/http/handlers/error-report-handlers';

afterEach(() => resetClientMemorySampleForTest());

describe('前端 store 内存归因样本存储', () => {
  test('默认无样本；reset 后可清空', () => {
    expect(getClientMemorySample()).toBeNull();
    resetClientMemorySampleForTest();
  });
});
