/**
 * FineGrainedPermissionManager 非法条件 deny fail-closed 回归（issue #984）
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

function makeManager() {
  const dir = mkdtempSync(join(tmpdir(), 'liri-fine-invalid-cond-'));
  tmpDirs.push(dir);
  return createFineGrainedPermissionManager(new FilePermissionStorage(dir));
}

const context = {
  userId: 'u1',
  resource: {
    id: 'bash',
    type: ResourceType.TOOL,
    name: 'bash',
  } as Resource,
  operation: OperationType.READ,
};

describe('FineGrainedPermissionManager 非法条件 fail-closed（issue #984）', () => {
  it('deny 规则条件非法时视为命中，不允许后续 allow 绕过', async () => {
    const manager = makeManager();
    await manager.addRule({
      id: 'deny-bad',
      resourceId: 'bash',
      operation: OperationType.ALL,
      action: PermissionAction.DENY,
      condition: '{bad',
      priority: 0,
      createdAt: 1,
      updatedAt: 1,
    });
    await manager.addRule({
      id: 'allow-after',
      resourceId: 'bash',
      operation: OperationType.ALL,
      action: PermissionAction.ALLOW,
      priority: 1,
      createdAt: 1,
      updatedAt: 1,
    });

    const decision = await manager.checkPermission(context);
    expect(decision.action).toBe(PermissionAction.DENY);
  });

  it('allow 规则条件非法时不授予权限（落默认 ASK）', async () => {
    const manager = makeManager();
    await manager.addRule({
      id: 'allow-bad',
      resourceId: 'bash',
      operation: OperationType.ALL,
      action: PermissionAction.ALLOW,
      condition: '{bad',
      priority: 0,
      createdAt: 1,
      updatedAt: 1,
    });

    const decision = await manager.checkPermission(context);
    expect(decision.action).toBe(PermissionAction.ASK);
  });
});
