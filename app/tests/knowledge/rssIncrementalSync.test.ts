/**
 * Issue #1416：RSSConnector 增量同步不重复计数旧条目。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { RSSConnector } from '@openliri/knowledge/datasource/RSSConnector';

let originalFetch: typeof globalThis.fetch;
let feedXml = '';

function rssItem(guid: string): string {
  return `<item><guid>${guid}</guid><title>${guid}</title><description>${guid}</description></item>`;
}

beforeEach(() => {
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(`<rss><channel>${feedXml}</channel></rss>`, {
      status: 200,
    })) as unknown as typeof globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('RSSConnector 增量同步', () => {
  it('新条目插入后旧条目不重复计数；重复同步 added=0', async () => {
    const connector = new RSSConnector({
      type: 'rss',
      enabled: true,
      url: 'https://example.test/feed.xml',
      intervalMs: 3600000,
      maxItems: 10,
    });

    feedXml = rssItem('B');
    const r1 = await connector.sync();
    expect(r1.added).toBe(1);
    expect((await connector.getLastSyncState())?.lastItemId).toBe('B');

    feedXml = rssItem('A') + rssItem('B');
    const r2 = await connector.sync();
    expect(r2.added).toBe(1);
    expect((await connector.getLastSyncState())?.lastItemId).toBe('A');

    const r3 = await connector.sync();
    expect(r3.added).toBe(0);
  });
});
