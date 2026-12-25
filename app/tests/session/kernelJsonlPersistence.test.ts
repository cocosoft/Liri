/**
 * 新内核 JSONL 持久化后端契约测试。
 */
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { runSessionPersistenceContractSuite } from './contracts/sessionPersistenceContractSuite';

runSessionPersistenceContractSuite({
  name: 'JsonlSessionPersistence (kernel v1)',
  create: (rootDir) =>
      new JsonlSessionPersistence(rootDir, { currentGeneration: 1 }),
  eventsFile: (rootDir, sessionId) =>
    join(rootDir, `s_${encodeURIComponent(sessionId)}`, 'events.jsonl'),
  formatFile: (rootDir, sessionId) =>
    join(rootDir, `s_${encodeURIComponent(sessionId)}`, 'format.json'),
});
