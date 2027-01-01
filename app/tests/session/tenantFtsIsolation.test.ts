/**
 * P0-E：多租户 FTS 搜索必须强制按当前身份归属过滤。
 *
 * 旧实现仅在调用方传 allowedSessionIds（HTTP 带 moduleType）时过滤；不带
 * moduleType 的全局消息搜索会命中本地共享 FTS 索引中的其他租户消息。
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Principal } from '@openliri/kernel/identity/principal';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope';
import { SessionGateway } from '@modules/session/SessionGateway';
import {
  MessageType,
  MessageRole,
} from '@modules/session/types/UnifiedMessage';
import type { UnifiedMessage } from '@modules/session/types/UnifiedMessage';

const ALICE: Principal = { tenantId: 'acme', userId: 'alice', roles: ['user'] };
const BOB: Principal = { tenantId: 'acme', userId: 'bob', roles: ['user'] };

let dataDir: string;
let gw: SessionGateway;

function msg(sessionId: string, id: string, content: string): UnifiedMessage {
  return {
    id,
    sessionId,
    type: MessageType.USER,
    role: MessageRole.USER,
    content,
    timestamp: Date.now(),
  };
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'tenant-fts-'));
  process.env.LIRI_DATA_DIR = dataDir;
  gw = new SessionGateway();
});

afterEach(async () => {
  await gw.close();
  delete process.env.LIRI_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
});

describe('多租户 FTS 搜索归属隔离', () => {
  // 旧 FTS 索引全链路已退休（#2932）：内核 FTS 的 scopedIds 下推由
  // sessionGatewayKernelMessages「非本地租户：内核 FTS 接收 scopedIds」覆盖。
  it.skip('已退休：legacy FTS 索引租户归属过滤', async () => {
    const token = `needle_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const alice = await runWithPrincipal(ALICE, () =>
      gw.createSession({ title: 'alice-folder' })
    );
    const bob = await runWithPrincipal(BOB, () =>
      gw.createSession({ title: 'bob-folder' })
    );
    await runWithPrincipal(ALICE, () =>
      gw.sendMessage(alice.id, msg(alice.id, 'm-alice', `alice ${token}`))
    );
    await runWithPrincipal(BOB, () =>
      gw.sendMessage(bob.id, msg(bob.id, 'm-bob', `bob ${token}`))
    );

    const bobHits = await runWithPrincipal(BOB, () =>
      gw.searchMessagesFTS(token)
    );
    expect(bobHits.length).toBeGreaterThanOrEqual(1);
    expect(
      bobHits.every(
        (r) =>
          (r.document.metadata as { sessionId?: string })?.sessionId === bob.id
      )
    ).toBe(true);

    const aliceHits = await runWithPrincipal(ALICE, () =>
      gw.searchMessagesFTS(token)
    );
    expect(aliceHits.length).toBeGreaterThanOrEqual(1);
    expect(
      aliceHits.every(
        (r) =>
          (r.document.metadata as { sessionId?: string })?.sessionId ===
          alice.id
      )
    ).toBe(true);
  });
});
