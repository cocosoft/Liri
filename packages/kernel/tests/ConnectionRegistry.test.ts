import { describe, expect, it } from 'bun:test';

import { connectionRegistry } from '../src/core/connections/ConnectionRegistry';

describe('ConnectionRegistry 重新注册更新', () => {
  it('更新已有连接时 docRef 与其它字段一起更新，可清除为 undefined', () => {
    const id = 'docref-update-case';
    connectionRegistry.register({
      id,
      from: 'OldFrom',
      to: 'OldTo',
      type: 'api-route',
      status: 'active',
      heartbeatCheck: false,
      docRef: 'old.md',
    });

    connectionRegistry.register({
      id,
      from: 'NewFrom',
      to: 'NewTo',
      type: 'lifecycle',
      status: 'active',
      heartbeatCheck: true,
      docRef: 'new.md',
    });

    let conn = connectionRegistry.getAll().find((c) => c.id === id);
    expect(conn).toBeDefined();
    expect(conn?.from).toBe('NewFrom');
    expect(conn?.to).toBe('NewTo');
    expect(conn?.type).toBe('lifecycle');
    expect(conn?.status).toBe('active');
    expect(conn?.heartbeatCheck).toBe(true);
    expect(conn?.docRef).toBe('new.md');

    connectionRegistry.register({
      id,
      from: 'NewFrom',
      to: 'NewTo',
      type: 'lifecycle',
      status: 'active',
      heartbeatCheck: true,
    });

    conn = connectionRegistry.getAll().find((c) => c.id === id);
    expect(conn?.docRef).toBeUndefined();
  });
});
