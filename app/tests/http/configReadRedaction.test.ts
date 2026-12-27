/**
 * HTTP 配置读取脱敏回归（issue #263）
 */
import { describe, expect, it, spyOn } from 'bun:test';
import type http from 'http';
import { getConfigManager } from '@openliri/infra/config';
import {
  handleGetConfig,
  handleListConfig,
} from '../../src/infrastructure/http/handlers/config-handlers.js';

function createRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: Record<string, unknown> };
} {
  const out = { status: 0, body: '' };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
      return res;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    read: () => ({
      status: out.status,
      body: out.body ? JSON.parse(out.body) : {},
    }),
  };
}

describe('HTTP 配置读取脱敏（issue #263）', () => {
  it('list/get 返回脱敏值并保留非敏感字段与点号路径', async () => {
    const rawConfig = {
      apiKey: 'sk-secret-value',
      oauth: { clientSecret: 'cs-secret', clientId: 'cid-public' },
      theme: 'dark',
      model: 'gpt-x',
    };
    const spy = spyOn(getConfigManager(), 'getGlobalConfig').mockReturnValue(
      rawConfig as never
    );
    try {
      const list = createRes();
      await handleListConfig(
        {} as never,
        {} as http.IncomingMessage,
        list.res
      );
      const listBody = list.read().body;
      expect(listBody['apiKey']).toBe('***');
      expect((listBody['oauth'] as Record<string, unknown>)['clientSecret']).toBe(
        '***'
      );
      // 现有 ConfigRedactor 对 oauth.* 整段路径脱敏
      expect((listBody['oauth'] as Record<string, unknown>)['clientId']).toBe(
        '***'
      );
      expect(listBody['theme']).toBe('dark');
      expect(listBody['model']).toBe('gpt-x');

      const getKey = async (key: string) => {
        const out = createRes();
        await handleGetConfig(
          {} as never,
          {} as http.IncomingMessage,
          out.res,
          key
        );
        return out.read().body;
      };
      expect((await getKey('apiKey'))['value']).toBe('***');
      expect((await getKey('oauth.clientSecret'))['value']).toBe('***');
      expect((await getKey('oauth.clientId'))['value']).toBe('***');
      expect((await getKey('theme'))['value']).toBe('dark');
      expect((await getKey('model'))['value']).toBe('gpt-x');
    } finally {
      spy.mockRestore();
    }
  });
});
