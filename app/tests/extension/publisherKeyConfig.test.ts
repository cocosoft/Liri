import { describe, expect, it } from 'bun:test';

import { parsePublisherPublicKeys } from '../../src/extension/PublisherKeyConfig';

describe('PublisherKeyConfig（W6）', () => {
  it('未配置返回 undefined；合法 JSON 提取发布者公钥', () => {
    expect(parsePublisherPublicKeys(undefined)).toBeUndefined();
    expect(parsePublisherPublicKeys('   ')).toBeUndefined();
    expect(
      parsePublisherPublicKeys('{"openliri":" PUBLICKEY ","x":"y"}')
    ).toEqual({ openliri: 'PUBLICKEY', x: 'y' });
  });

  it('配置非法时返回空公钥表（fail-closed）', () => {
    expect(parsePublisherPublicKeys('not-json')).toEqual({});
    expect(parsePublisherPublicKeys('[]')).toEqual({});
    expect(parsePublisherPublicKeys('{"openliri":123}')).toEqual({});
  });
});
