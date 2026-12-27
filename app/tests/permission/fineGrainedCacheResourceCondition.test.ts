/**
 * FineGrainedPermissionManager resource 条件缓存键回归（issue #902）
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OperationType,
  PermissionAction,
  ResourceType,
  type Resource,
} from '@openliri/infra/permission';
import { FilePermissionStorage } from '@openliri/infra/permission/FilePermissionStorage';
import { createFineGrainedPermissionManager } from '@openliri/infra/permission/FineGrainedPermissionManager';

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // 忽略清理失败
    }
  }
});

describe('FineGrainedPermissionManager resource 条件缓存键（issue #902）', () => {
  it('resource 扩展字段不同不命中同一缓存决策', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-fine-grained-cache-'));
    tmpDirs.push(dir);
    const manager = createFineGrainedPermissionManager(
      new FilePermissionStorage(dir)
    );
    await manager.addRule({
      id: 'owner-allow',
      resourceId: 'doc1',
      operation: OperationType.ALL,
      action: PermissionAction.ALLOW,
      condition: JSON.stringify({
        path: 'resource.owner',
        op: 'eq',
        value: 'alice',
      }),
      priority: 0,
      createdAt: 1,
      updatedAt: 1,
    });

    const base = {
      id: 'doc1',
      type: ResourceType.FILE,
      name: 'doc',
      path: '/doc',
    };
    const alice = await manager.checkPermission({
      userId: 'u1',
      resource: { ...base, owner: 'alice' } as Resource,
      operation: OperationType.READ,
    });
    expect(alice.action).toBe(PermissionAction.ALLOW);

    const bob = await manager.checkPermission({
      userId: 'u1',
      resource: { ...base, owner: 'bob' } as Resource,
      operation: OperationType.READ,
    });
    expect(bob.action).toBe(PermissionAction.ASK);
  });
});
