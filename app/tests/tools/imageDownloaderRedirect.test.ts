/**
 * Issue #1314：ImageDownloader 重定向后的 DNS rebinding 判定应只在同主机时比较前后解析 IP，
 * 跨主机（CDN/签名 URL）重定向不得误判拦截。
 */
import { describe, it, expect } from 'bun:test';
import * as downloaderModule from '../../../packages/tool-media/src/tool-media/ImageDownloader';

interface RebindingInput {
  originalHostname: string;
  originalIps: readonly string[];
  finalHostname: string;
  finalIps: readonly string[];
}
type RebindingFn = (input: RebindingInput) => boolean;

const isDnsRebindingSuspected = (
  downloaderModule as unknown as {
    isDnsRebindingSuspected?: RebindingFn;
  }
).isDnsRebindingSuspected;

describe('ImageDownloader 重定向 DNS rebinding 判定（Issue #1314）', () => {
  it('导出 isDnsRebindingSuspected 纯函数', () => {
    expect(typeof isDnsRebindingSuspected).toBe('function');
  });

  it('同主机 IP 变化才判疑似 rebinding', () => {
    expect(
      isDnsRebindingSuspected!({
        originalHostname: 'img.example.com',
        originalIps: ['1.1.1.1'],
        finalHostname: 'IMG.EXAMPLE.COM',
        finalIps: ['127.0.0.1'],
      })
    ).toBe(true);
    expect(
      isDnsRebindingSuspected!({
        originalHostname: 'img.example.com',
        originalIps: ['1.1.1.1'],
        finalHostname: 'img.example.com',
        finalIps: ['1.1.1.1', '2.2.2.2'],
      })
    ).toBe(false);
  });

  it('跨主机重定向不误判为 rebinding', () => {
    expect(
      isDnsRebindingSuspected!({
        originalHostname: 'a.example.com',
        originalIps: ['1.1.1.1'],
        finalHostname: 'cdn.example.net',
        finalIps: ['2.2.2.2'],
      })
    ).toBe(false);
  });

  it('IP 列表为空时不误判', () => {
    expect(
      isDnsRebindingSuspected!({
        originalHostname: 'img.example.com',
        originalIps: [],
        finalHostname: 'img.example.com',
        finalIps: ['127.0.0.1'],
      })
    ).toBe(false);
    expect(
      isDnsRebindingSuspected!({
        originalHostname: 'img.example.com',
        originalIps: ['1.1.1.1'],
        finalHostname: 'img.example.com',
        finalIps: [],
      })
    ).toBe(false);
  });
});
