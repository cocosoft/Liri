/**
 * FineGrainedPermissionManager getCacheVersion 异常 fail-closed 回归（issue #987）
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

describe('FineGrainedPermissionManager 缓存版本异常 fail-closed（issue #987）', () => {
  it('getCacheVersion 抛错时返回 DENY 不 reject，恢复后正常判定', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-fine-cache-version-'));
    tmpDirs.push(dir);
    const storage = new FilePermissionStorage(dir);
    const manager = createFineGrainedPermissionManager(storage);
    await manager.addRule({
      id: 'allow-bash',
      resourceId: 'bash',
      operation: OperationType.ALL,
      action: PermissionAction.ALLOW,
      priority: 0,
      createdAt: 1,
      updatedAt: 1,
    });

    const context = {
      userId: 'u1',
      resource: {
        id: 'bash',
        type: ResourceType.TOOL,
        name: 'bash',
      } as Resource,
      operation: OperationType.READ,
    };

    storage.getCacheVersion = async () => {
      throw new Error('stat-fail');
    };
    try {
      const decision = await manager.checkPermission(context);
      expect(decision.action).toBe(PermissionAction.DENY);
    } finally {
      delete (storage as { getCacheVersion?: unknown }).getCacheVersion;
    }

    const recovered = await manager.checkPermission(context);
    expect(recovered.action).toBe(PermissionAction.ALLOW);
  });
});
