import type { Message } from '@modules/session/types/message';
// C1（2026-10-09）：检查点 id 熵源改用 crypto
import { randomIdSuffix } from '@openliri/infra/utils/common';
import type {
  SessionMetadata,
  DataSessionStatus,
} from '@modules/session/types/session';
import type {
  SessionCheckpoint,
  CheckpointService,
  CheckpointDiff,
  CreateCheckpointParams,
} from '@modules/session/types/checkpoint';
import type { CheckpointStorage } from '@modules/session/types/checkpoint';
import { getLogger } from '@openliri/infra/monitoring';
import { isCheckpointLogEnabled } from '@openliri/infra/config';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';

const logger = getLogger('chat:sessionCheckpoint');

export class SessionCheckpointService implements CheckpointService {
  private injectedStorage?: CheckpointStorage;

  constructor(storage?: CheckpointStorage) {
    this.injectedStorage = storage;
  }

  /**
   * 多租户 P1（2026-10-21）：每次调用按当前请求身份取检查点库（未注入时），
   * 避免单个实例把多用户检查点写进同一库。
   */
  private currentStorage(): CheckpointStorage {
    if (this.injectedStorage) return this.injectedStorage;
    const { getCheckpointDatabase } =
      require('./CheckpointDatabase') as typeof import('./CheckpointDatabase');
    return getCheckpointDatabase();
  }

  private generateCheckpointId(): string {
    return 'cp_' + Date.now().toString(36) + randomIdSuffix(8);
  }

  async createCheckpoint(
    params: CreateCheckpointParams
  ): Promise<SessionCheckpoint> {
    const sessionId = params.sessionId;

    const checkpoint: SessionCheckpoint = {
      id: this.generateCheckpointId(),
      sessionId,
      label: params.label,
      description: params.description,
      createdAt: Date.now(),
      messages: [],
      // P1 修复：透传调用方提供的 metadata（如 abortRecovery 标记），此前固定空对象导致标记丢失
      metadata: params.metadata ?? ({} as SessionMetadata),
      state: 'active' as DataSessionStatus,
      tokenCount: params.tokenCount,
      autoCreated: params.autoCreated ?? false,
    };

    await this.currentStorage().saveCheckpoint(checkpoint);

    if (isCheckpointLogEnabled()) {
      logger.info('Checkpoint created', {
        checkpointId: checkpoint.id,
        sessionId,
        label: params.label,
        autoCreated: checkpoint.autoCreated,
      });
    }

    return checkpoint;
  }

  async saveCheckpointWithData(
    sessionId: string,
    messages: Message[],
    metadata: SessionMetadata,
    state: DataSessionStatus,
    label?: string,
    description?: string,
    autoCreated?: boolean,
    tokenCount?: number
  ): Promise<SessionCheckpoint> {
    const checkpoint: SessionCheckpoint = {
      id: this.generateCheckpointId(),
      sessionId,
      label,
      description,
      createdAt: Date.now(),
      messages: JSON.parse(JSON.stringify(messages)),
      metadata: JSON.parse(JSON.stringify(metadata)),
      state,
      tokenCount,
      autoCreated: autoCreated ?? false,
    };

    await this.currentStorage().saveCheckpoint(checkpoint);

    if (isCheckpointLogEnabled()) {
      logger.info('Checkpoint saved with data', {
        checkpointId: checkpoint.id,
        sessionId,
        messageCount: messages.length,
        label,
        autoCreated: checkpoint.autoCreated,
      });
    }

    return checkpoint;
  }

  async listCheckpoints(sessionId: string): Promise<SessionCheckpoint[]> {
    return this.currentStorage().loadCheckpoints(sessionId);
  }

  async getCheckpoint(checkpointId: string): Promise<SessionCheckpoint | null> {
    return this.currentStorage().loadCheckpoint(checkpointId);
  }

  async rollbackToCheckpoint(
    checkpointId: string,
    currentSession: {
      messages: Message[];
      metadata: SessionMetadata;
      state: DataSessionStatus;
    }
  ): Promise<{
    messages: Message[];
    metadata: SessionMetadata;
    state: DataSessionStatus;
    diff: CheckpointDiff;
  }> {
    const checkpoint = await this.currentStorage().loadCheckpoint(checkpointId);
    if (!checkpoint) {
      throw new AppError(
        `Checkpoint not found: ${checkpointId}`,
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        '1000'
      );
    }

    const diff = this.computeDiff(currentSession, checkpoint);

    if (isCheckpointLogEnabled()) {
      logger.info('Rolled back to checkpoint', {
        checkpointId,
        sessionId: checkpoint.sessionId,
        diff,
      });
    }

    return {
      messages: JSON.parse(JSON.stringify(checkpoint.messages)),
      metadata: JSON.parse(JSON.stringify(checkpoint.metadata)),
      state: checkpoint.state,
      diff,
    };
  }

  async deleteCheckpoint(checkpointId: string): Promise<void> {
    await this.currentStorage().deleteCheckpoint(checkpointId);

    if (isCheckpointLogEnabled()) {
      logger.info('Checkpoint deleted', { checkpointId });
    }
  }

  async deleteSessionCheckpoints(sessionId: string): Promise<void> {
    await this.currentStorage().deleteSessionCheckpoints(sessionId);

    if (isCheckpointLogEnabled()) {
      logger.info('All checkpoints deleted for session', { sessionId });
    }
  }

  async getLatestCheckpoint(
    sessionId: string
  ): Promise<SessionCheckpoint | null> {
    return this.currentStorage().getLatestCheckpoint(sessionId);
  }

  async autoCreateCheckpoint(
    sessionId: string,
    messages: Message[],
    metadata: SessionMetadata,
    state: DataSessionStatus
  ): Promise<SessionCheckpoint> {
    const latestCheckpoint =
      await this.currentStorage().getLatestCheckpoint(sessionId);

    if (
      latestCheckpoint &&
      latestCheckpoint.messages.length === messages.length
    ) {
      return latestCheckpoint;
    }

    return this.saveCheckpointWithData(
      sessionId,
      messages,
      metadata,
      state,
      undefined,
      undefined,
      true
    );
  }

  private computeDiff(
    current: {
      messages: Message[];
      metadata: SessionMetadata;
      state: DataSessionStatus;
    },
    checkpoint: SessionCheckpoint
  ): CheckpointDiff {
    const currentCount = current.messages.length;
    const checkpointCount = checkpoint.messages.length;
    const addedMessages =
      currentCount > checkpointCount ? currentCount - checkpointCount : 0;
    const removedMessages =
      checkpointCount > currentCount ? checkpointCount - currentCount : 0;
    const stateChanged = current.state !== checkpoint.state;
    const metadataChanged =
      JSON.stringify(current.metadata) !== JSON.stringify(checkpoint.metadata);

    const summaryParts: string[] = [];
    if (addedMessages > 0)
      summaryParts.push(`${addedMessages} messages will be removed`);
    if (removedMessages > 0)
      summaryParts.push(`${removedMessages} messages will be restored`);
    if (stateChanged)
      summaryParts.push(
        `state will change from ${current.state} to ${checkpoint.state}`
      );
    if (metadataChanged) summaryParts.push('metadata will be restored');

    const summary =
      summaryParts.length > 0
        ? summaryParts.join(', ') + ' after rollback'
        : 'no changes after rollback';

    return {
      addedMessages,
      removedMessages,
      stateChanged,
      metadataChanged,
      summary,
    };
  }
}

let checkpointServiceInstance: SessionCheckpointService | null = null;

export function getCheckpointService(): SessionCheckpointService {
  if (!checkpointServiceInstance) {
    checkpointServiceInstance = new SessionCheckpointService();
  }
  return checkpointServiceInstance;
}

export function createCheckpointService(
  storage?: CheckpointStorage
): SessionCheckpointService {
  return new SessionCheckpointService(storage);
}
