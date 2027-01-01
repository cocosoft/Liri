import { newId } from './crypto';
import { HttpError } from './errors';
import { hasTenantPermission, type TenantPermission } from './policy';
import type { CloudAuthStore } from './store';
import type {
  CloudSessionRecord,
  MembershipRole,
  WorkspaceRecord,
} from './types';

const MAX_WORKSPACE_NAME_LENGTH = 120;
const MAX_SESSION_TITLE_LENGTH = 200;
const MAX_SESSION_CONTENT_BYTES = 32 * 1024;

export class CloudResourceService {
  constructor(
    private readonly store: CloudAuthStore,
    private readonly now: () => number
  ) {}

  private assertPermission(
    role: MembershipRole,
    permission: TenantPermission
  ): void {
    if (!hasTenantPermission(role, permission)) {
      throw new HttpError(403, 'FORBIDDEN', 'Insufficient role');
    }
  }

  private audit(input: {
    actorId: string;
    tenantId: string;
    action: string;
    resourceType: string;
    resourceId: string;
    requestId?: string;
  }): void {
    this.store.insertAuditEvent({
      id: newId('audit'),
      occurredAt: this.now(),
      actorType: 'user',
      actorId: input.actorId,
      tenantId: input.tenantId,
      action: input.action,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      result: 'success',
      requestId: input.requestId ?? null,
      clientId: null,
      reasonCode: null,
    });
  }

  private normalizeContent(content: unknown): unknown {
    const value = content === undefined ? {} : content;
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(value);
    } catch {
      throw new HttpError(
        400,
        'VALIDATION_FAILED',
        'Session content must be JSON serializable'
      );
    }
    if (serialized === undefined) {
      throw new HttpError(
        400,
        'VALIDATION_FAILED',
        'Session content must be JSON serializable'
      );
    }
    if (Buffer.byteLength(serialized, 'utf8') > MAX_SESSION_CONTENT_BYTES) {
      throw new HttpError(
        400,
        'VALIDATION_FAILED',
        'Session content exceeds 32 KiB limit'
      );
    }
    return JSON.parse(serialized) as unknown;
  }

  listWorkspaces(
    tenantId: string,
    role: MembershipRole,
    limit: number,
    cursor?: { createdAt: number; id: string }
  ): WorkspaceRecord[] {
    this.assertPermission(role, 'readCloudResources');
    return this.store.listWorkspacesPage(tenantId, limit, cursor);
  }

  createWorkspace(
    tenantId: string,
    userId: string,
    role: MembershipRole,
    nameInput: string,
    requestId?: string
  ): WorkspaceRecord {
    this.assertPermission(role, 'writeCloudResources');
    const name = nameInput.trim();
    if (!name || name.length > MAX_WORKSPACE_NAME_LENGTH) {
      throw new HttpError(
        400,
        'VALIDATION_FAILED',
        'Workspace name must be 1-120 characters'
      );
    }
    const now = this.now();
    const record: WorkspaceRecord = {
      id: newId('workspace'),
      tenantId,
      name,
      createdBy: userId,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    this.store.insertWorkspace(record);
    this.audit({
      actorId: userId,
      tenantId,
      action: 'workspace.create',
      resourceType: 'workspace',
      resourceId: record.id,
      requestId,
    });
    return record;
  }

  listSessions(
    tenantId: string,
    userId: string,
    role: MembershipRole,
    limit: number,
    cursor?: { createdAt: number; id: string }
  ): CloudSessionRecord[] {
    this.assertPermission(role, 'readCloudResources');
    return this.store.listCloudSessionsPage(
      tenantId,
      userId,
      limit,
      cursor
    );
  }

  createSession(
    tenantId: string,
    userId: string,
    role: MembershipRole,
    input: { title: string; workspaceId?: string; content?: unknown },
    requestId?: string
  ): CloudSessionRecord {
    this.assertPermission(role, 'writeCloudResources');
    const title = input.title.trim();
    if (!title || title.length > MAX_SESSION_TITLE_LENGTH) {
      throw new HttpError(
        400,
        'VALIDATION_FAILED',
        'Session title must be 1-200 characters'
      );
    }
    let workspaceId: string | null = null;
    if (input.workspaceId) {
      const workspace = this.store.findWorkspaceById(input.workspaceId);
      if (!workspace || workspace.tenantId !== tenantId) {
        throw new HttpError(404, 'NOT_FOUND', 'Workspace not found');
      }
      workspaceId = workspace.id;
    }
    const content = this.normalizeContent(input.content);
    const now = this.now();
    const record: CloudSessionRecord = {
      id: newId('session'),
      tenantId,
      userId,
      workspaceId,
      title,
      content,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    this.store.insertCloudSession(record);
    this.audit({
      actorId: userId,
      tenantId,
      action: 'cloud_session.create',
      resourceType: 'cloud_session',
      resourceId: record.id,
      requestId,
    });
    return record;
  }

  updateWorkspace(
    tenantId: string,
    userId: string,
    role: MembershipRole,
    workspaceId: string,
    input: { name: string; version: number },
    requestId?: string
  ): WorkspaceRecord {
    this.assertPermission(role, 'writeCloudResources');
    if (!Number.isInteger(input.version) || input.version < 1) {
      throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid version');
    }
    const name = input.name.trim();
    if (!name || name.length > MAX_WORKSPACE_NAME_LENGTH) {
      throw new HttpError(
        400,
        'VALIDATION_FAILED',
        'Workspace name must be 1-120 characters'
      );
    }
    const workspace = this.store.findWorkspaceById(workspaceId);
    if (!workspace || workspace.tenantId !== tenantId) {
      throw new HttpError(404, 'NOT_FOUND', 'Workspace not found');
    }
    if (workspace.version !== input.version) {
      throw new HttpError(
        409,
        'VERSION_CONFLICT',
        'Workspace was modified by another request'
      );
    }
    const now = this.now();
    const updated = this.store.updateWorkspace(
      workspaceId,
      tenantId,
      name,
      input.version,
      now
    );
    if (!updated) {
      throw new HttpError(
        409,
        'VERSION_CONFLICT',
        'Workspace was modified by another request'
      );
    }
    this.audit({
      actorId: userId,
      tenantId,
      action: 'workspace.update',
      resourceType: 'workspace',
      resourceId: workspaceId,
      requestId,
    });
    return this.store.findWorkspaceById(workspaceId) as WorkspaceRecord;
  }

  deleteWorkspace(
    tenantId: string,
    userId: string,
    role: MembershipRole,
    workspaceId: string,
    requestId?: string
  ): { deleted: true } {
    this.assertPermission(role, 'writeCloudResources');
    const workspace = this.store.findWorkspaceById(workspaceId);
    if (!workspace || workspace.tenantId !== tenantId) {
      throw new HttpError(404, 'NOT_FOUND', 'Workspace not found');
    }
    this.store.deleteWorkspace(workspaceId, tenantId, this.now());
    this.audit({
      actorId: userId,
      tenantId,
      action: 'workspace.delete',
      resourceType: 'workspace',
      resourceId: workspaceId,
      requestId,
    });
    return { deleted: true };
  }

  updateSession(
    tenantId: string,
    userId: string,
    role: MembershipRole,
    sessionId: string,
    input: {
      title?: string;
      workspaceId?: string | null;
      content?: unknown;
      version: number;
    },
    requestId?: string
  ): CloudSessionRecord {
    this.assertPermission(role, 'writeCloudResources');
    if (!Number.isInteger(input.version) || input.version < 1) {
      throw new HttpError(400, 'VALIDATION_FAILED', 'Invalid version');
    }
    const existing = this.store.findCloudSessionById(sessionId);
    if (
      !existing ||
      existing.tenantId !== tenantId ||
      existing.userId !== userId
    ) {
      throw new HttpError(404, 'NOT_FOUND', 'Session not found');
    }
    if (existing.version !== input.version) {
      throw new HttpError(
        409,
        'VERSION_CONFLICT',
        'Session was modified by another request'
      );
    }
    const title =
      input.title === undefined ? existing.title : input.title.trim();
    if (!title || title.length > MAX_SESSION_TITLE_LENGTH) {
      throw new HttpError(
        400,
        'VALIDATION_FAILED',
        'Session title must be 1-200 characters'
      );
    }
    let workspaceId = existing.workspaceId;
    if (input.workspaceId !== undefined) {
      if (input.workspaceId === null) {
        workspaceId = null;
      } else {
        const workspace = this.store.findWorkspaceById(input.workspaceId);
        if (!workspace || workspace.tenantId !== tenantId) {
          throw new HttpError(404, 'NOT_FOUND', 'Workspace not found');
        }
        workspaceId = workspace.id;
      }
    }
    const content =
      input.content === undefined
        ? existing.content
        : this.normalizeContent(input.content);
    const updated = this.store.updateCloudSession(
      sessionId,
      tenantId,
      userId,
      { title, workspaceId, content },
      input.version,
      this.now()
    );
    if (!updated) {
      throw new HttpError(
        409,
        'VERSION_CONFLICT',
        'Session was modified by another request'
      );
    }
    this.audit({
      actorId: userId,
      tenantId,
      action: 'cloud_session.update',
      resourceType: 'cloud_session',
      resourceId: sessionId,
      requestId,
    });
    return this.store.findCloudSessionById(sessionId) as CloudSessionRecord;
  }

  deleteSession(
    tenantId: string,
    userId: string,
    role: MembershipRole,
    sessionId: string,
    requestId?: string
  ): { deleted: true } {
    this.assertPermission(role, 'writeCloudResources');
    const existing = this.store.findCloudSessionById(sessionId);
    if (
      !existing ||
      existing.tenantId !== tenantId ||
      existing.userId !== userId
    ) {
      throw new HttpError(404, 'NOT_FOUND', 'Session not found');
    }
    this.store.deleteCloudSession(sessionId, tenantId, userId);
    this.audit({
      actorId: userId,
      tenantId,
      action: 'cloud_session.delete',
      resourceType: 'cloud_session',
      resourceId: sessionId,
      requestId,
    });
    return { deleted: true };
  }
}
