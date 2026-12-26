import { describe, expect, it } from 'bun:test';
import { Session } from '../../../packages/service/src/session/models/Session';
import { SessionMetadata } from '../../../packages/service/src/session/models/SessionMetadata';
import { SessionState } from '../../../packages/service/src/session/models/SessionState';

describe('会话模型无损往返（DSH session-format lossless snapshot 对齐）', () => {
  it('SessionMetadata 往返保留声明与未声明字段，不污染原型', () => {
    const meta = new SessionMetadata('标题', ['tag'], 'default');
    Object.assign(meta as unknown as Record<string, unknown>, {
      approvalMode: 'auto-local',
      sandboxPermissionLevel: 'standard',
      lastReadSeq: 42,
      archivedAt: null,
      titleStage: 'final',
      autoResumeMode: 'ask',
      sideChat: true,
      workspacePath: 'E:/proj',
      model: 'm-1',
      providerId: 'p-1',
      metadataRevision: 7,
      section: '分区',
    });
    const round = SessionMetadata.fromJSON(JSON.parse(JSON.stringify(meta)));
    expect(round.toJSON()).toEqual(meta.toJSON());
    expect(JSON.parse(JSON.stringify(meta))).toMatchObject({
      approvalMode: 'auto-local',
      sandboxPermissionLevel: 'standard',
      lastReadSeq: 42,
      archivedAt: null,
      titleStage: 'final',
      autoResumeMode: 'ask',
      sideChat: true,
      workspacePath: 'E:/proj',
      model: 'm-1',
      providerId: 'p-1',
    });
    expect((round as unknown as Record<string, unknown>).section).toBe('分区');
    expect((round as unknown as Record<string, unknown>).metadataRevision).toBe(
      7
    );

    const polluted = SessionMetadata.fromJSON(
      JSON.parse('{"title":"x","__proto__":{"polluted":true}}')
    );
    expect(
      (polluted as unknown as Record<string, unknown>).polluted
    ).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('Session.fromJSON 还原 SessionMetadata/SessionState 实例且连续 toJSON 不抛错', () => {
    const meta = new SessionMetadata('会话', [], 'default');
    (meta as unknown as Record<string, unknown>).titleStage = 'final';
    const state = new SessionState('idle');
    const session = new Session(
      's1',
      meta,
      state,
      [],
      new Date(1),
      new Date(2)
    );
    const json = JSON.parse(JSON.stringify(session));
    const restored = Session.fromJSON(json);
    expect(restored.metadata).toBeInstanceOf(SessionMetadata);
    expect(restored.state).toBeInstanceOf(SessionState);
    expect(() => restored.metadata.toJSON()).not.toThrow();
    expect(JSON.parse(JSON.stringify(restored))).toEqual(json);
    const again = Session.fromJSON(JSON.parse(JSON.stringify(restored)));
    expect(again.metadata.toJSON()).toEqual(meta.toJSON());
  });
});
