/**
 * 状态机 P2 批次 2（2027-01-02）：剩余 21 条 to-migrate 全量收口。
 *
 * 断言：规则表自洽（键=states、目标⊆states、非终态有出边）+ 目录登记（sourceFile/规则表锚点/终态）。
 */
import { describe, expect, test } from 'bun:test';
import { EMBEDDING_CIRCUIT_TRANSITIONS } from '../../src/ai/embedding/EmbeddingManager';
import { LLAMA_SERVER_TRANSITIONS } from '../../src/ai/local/llama/llamaCppSupport';
import { SETTLEMENT_DELIVERY_TRANSITIONS } from '../../src/chat/yield/SettlementOutbox';
import {
  WORKBENCH_EXTENSION_TRANSITIONS,
  WorkbenchExtensionHost,
} from '../../src/extension/WorkbenchExtensionHost';
import { PERSISTENT_QUEUE_TRANSITIONS } from '../../src/tasks/PersistentTaskQueue';
import {
  TICKET_ASSIGNMENT_TRANSITIONS,
  TICKET_REPORT_TRANSITIONS,
} from '../../src/tasks/ticketAssignmentStore';
import { DEVICE_PAIRING_TRANSITIONS } from '../../../packages/channels/src/channels/DevicePairingService';
import {
  WECHAT_CLI_TRANSITIONS,
  WeixinCliManager,
} from '../../../packages/channels/src/channels/wechat/cli-manager';
import { GOVERNANCE_TOOL_EXECUTION_TRANSITIONS } from '../../../packages/governance/src/governance/types/GovernanceTypes';
import { APPROVAL_WORKFLOW_TRANSITIONS } from '../../../packages/infra/src/config/enterprise/audit/ApprovalWorkflow';
import { EXEC_APPROVAL_TRANSITIONS } from '../../../packages/infra/src/config/enterprise/audit/ExecApprovalManager';
import { SANDBOX_STATUS_TRANSITIONS } from '../../../packages/infra/src/config/enterprise/sandbox/EnterpriseSandboxManager';
import { INCIDENT_TRANSITIONS } from '../../../packages/infra/src/monitoring/incidents/IncidentManager';
import { KNOWLEDGE_TASK_QUEUE_TRANSITIONS } from '../../../packages/knowledge/src/knowledge/TaskQueue';
import { OFFICE_EDIT_SESSION_TRANSITIONS } from '../../../packages/office-doc/src/office-doc/edit/OfficeEditSessionService';
import { TEAMMATE_TRANSITIONS } from '../../../packages/subagent/src/subagent/backends/TeammateBackend';
import { AGENT_RUN_TRANSITIONS } from '../../../packages/tool-agent/src/tool-agent/AgentTool/AgentRunLedger';
import { PERSISTED_RUN_TRANSITIONS } from '../../../packages/tool-agent/src/tool-agent/AgentTool/AgentRunStore';
import { OFFICE_CLI_INSTALL_TRANSITIONS as OFFICE_CLI_INSTALL_TRANSITIONS_CORE } from '../../../packages/office/src/office/doc/installation/OfficeCliInstallService';
import { OFFICE_CLI_INSTALL_TRANSITIONS as OFFICE_CLI_INSTALL_TRANSITIONS_DOC } from '../../../packages/office-doc/src/office-doc/installation/OfficeCliInstallService';
import { STATE_MACHINES } from '@openliri/infra/state/engine/stateMachineCatalog';
import { StateMachineRegistry } from '@openliri/infra/state/engine/StateMachineRegistry';
import type { StateMachine } from '@openliri/infra/state/engine/StateMachine';

type Rules = Record<string, readonly string[]>;

const CASES: Array<{
  id: string;
  rules: Rules;
  states: string[];
  terminalStates: string[];
  sourceFile: string;
  exportName: string;
}> = [
  {
    id: 'embeddingCircuit',
    rules: EMBEDDING_CIRCUIT_TRANSITIONS as Rules,
    states: ['closed', 'open', 'half-open'],
    terminalStates: [],
    sourceFile: 'app/src/ai/embedding/EmbeddingManager.ts',
    exportName: 'EMBEDDING_CIRCUIT_TRANSITIONS',
  },
  {
    id: 'llamaServer',
    rules: LLAMA_SERVER_TRANSITIONS as Rules,
    states: ['stopped', 'downloading', 'starting', 'running', 'error'],
    terminalStates: [],
    sourceFile: 'app/src/ai/local/llama/llamaCppSupport.ts',
    exportName: 'LLAMA_SERVER_TRANSITIONS',
  },
  {
    id: 'settlementOutbox',
    rules: SETTLEMENT_DELIVERY_TRANSITIONS as Rules,
    states: ['pending', 'attempting', 'delivered', 'failed', 'dropped'],
    terminalStates: ['delivered', 'dropped'],
    sourceFile: 'app/src/chat/yield/SettlementOutbox.ts',
    exportName: 'SETTLEMENT_DELIVERY_TRANSITIONS',
  },
  {
    id: 'workbenchExtension',
    rules: WORKBENCH_EXTENSION_TRANSITIONS as Rules,
    states: ['installed', 'enabled', 'loaded', 'unloaded'],
    terminalStates: [],
    sourceFile: 'app/src/extension/WorkbenchExtensionHost.ts',
    exportName: 'WORKBENCH_EXTENSION_TRANSITIONS',
  },
  {
    id: 'persistentTaskQueue',
    rules: PERSISTENT_QUEUE_TRANSITIONS as Rules,
    states: ['queued', 'dequeued', 'running', 'completed', 'failed'],
    terminalStates: ['completed', 'failed'],
    sourceFile: 'app/src/tasks/PersistentTaskQueue.ts',
    exportName: 'PERSISTENT_QUEUE_TRANSITIONS',
  },
  {
    id: 'ticketAssignment',
    rules: TICKET_ASSIGNMENT_TRANSITIONS as Rules,
    states: ['pending', 'running', 'ended'],
    terminalStates: ['ended'],
    sourceFile: 'app/src/tasks/ticketAssignmentStore.ts',
    exportName: 'TICKET_ASSIGNMENT_TRANSITIONS',
  },
  {
    id: 'ticketReport',
    rules: TICKET_REPORT_TRANSITIONS as Rules,
    states: ['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped'],
    terminalStates: [],
    sourceFile: 'app/src/tasks/ticketAssignmentStore.ts',
    exportName: 'TICKET_REPORT_TRANSITIONS',
  },
  {
    id: 'devicePairing',
    rules: DEVICE_PAIRING_TRANSITIONS as Rules,
    states: ['unpaired', 'pairing', 'paired', 'expired', 'rejected'],
    terminalStates: ['paired', 'expired', 'rejected'],
    sourceFile: 'packages/channels/src/channels/DevicePairingService.ts',
    exportName: 'DEVICE_PAIRING_TRANSITIONS',
  },
  {
    id: 'wechatCli',
    rules: WECHAT_CLI_TRANSITIONS as Rules,
    states: [
      'idle',
      'installing',
      'installed',
      'starting',
      'running',
      'waiting_scan',
      'logged_in',
      'error',
    ],
    terminalStates: [],
    sourceFile: 'packages/channels/src/channels/wechat/cli-manager.ts',
    exportName: 'WECHAT_CLI_TRANSITIONS',
  },
  {
    id: 'governanceToolExecution',
    rules: GOVERNANCE_TOOL_EXECUTION_TRANSITIONS as Rules,
    states: [
      'pending',
      'validating',
      'checking_permissions',
      'executing_hooks',
      'executing',
      'completed',
      'failed',
      'cancelled',
    ],
    terminalStates: ['completed', 'failed', 'cancelled'],
    sourceFile: 'packages/governance/src/governance/types/GovernanceTypes.ts',
    exportName: 'GOVERNANCE_TOOL_EXECUTION_TRANSITIONS',
  },
  {
    id: 'approvalWorkflow',
    rules: APPROVAL_WORKFLOW_TRANSITIONS as Rules,
    states: [
      'pending',
      'approved',
      'rejected',
      'escalated',
      'expired',
      'cancelled',
    ],
    terminalStates: ['approved', 'rejected', 'expired', 'cancelled'],
    sourceFile:
      'packages/infra/src/config/enterprise/audit/ApprovalWorkflow.ts',
    exportName: 'APPROVAL_WORKFLOW_TRANSITIONS',
  },
  {
    id: 'execApproval',
    rules: EXEC_APPROVAL_TRANSITIONS as Rules,
    states: ['pending', 'approved', 'rejected', 'cancelled', 'timed_out'],
    terminalStates: ['approved', 'rejected', 'cancelled', 'timed_out'],
    sourceFile:
      'packages/infra/src/config/enterprise/audit/ExecApprovalManager.ts',
    exportName: 'EXEC_APPROVAL_TRANSITIONS',
  },
  {
    id: 'enterpriseSandbox',
    rules: SANDBOX_STATUS_TRANSITIONS as Rules,
    states: ['creating', 'running', 'paused', 'stopped', 'error'],
    terminalStates: [],
    sourceFile:
      'packages/infra/src/config/enterprise/sandbox/EnterpriseSandboxManager.ts',
    exportName: 'SANDBOX_STATUS_TRANSITIONS',
  },
  {
    id: 'incident',
    rules: INCIDENT_TRANSITIONS as Rules,
    states: ['firing', 'acknowledged', 'investigating', 'resolved', 'closed'],
    terminalStates: [],
    sourceFile: 'packages/infra/src/monitoring/incidents/IncidentManager.ts',
    exportName: 'INCIDENT_TRANSITIONS',
  },
  {
    id: 'knowledgeTaskQueue',
    rules: KNOWLEDGE_TASK_QUEUE_TRANSITIONS as Rules,
    states: ['pending', 'running', 'done', 'failed', 'cancelled'],
    terminalStates: ['done', 'failed', 'cancelled'],
    sourceFile: 'packages/knowledge/src/knowledge/TaskQueue.ts',
    exportName: 'KNOWLEDGE_TASK_QUEUE_TRANSITIONS',
  },
  {
    id: 'officeEditSession',
    rules: OFFICE_EDIT_SESSION_TRANSITIONS as Rules,
    states: ['active', 'committed', 'discarded', 'conflict'],
    terminalStates: ['committed', 'discarded'],
    sourceFile:
      'packages/office-doc/src/office-doc/edit/OfficeEditSessionService.ts',
    exportName: 'OFFICE_EDIT_SESSION_TRANSITIONS',
  },
  {
    id: 'teammate',
    rules: TEAMMATE_TRANSITIONS as Rules,
    states: ['pending', 'starting', 'running', 'stopping', 'stopped', 'error'],
    terminalStates: [],
    sourceFile: 'packages/subagent/src/subagent/backends/TeammateBackend.ts',
    exportName: 'TEAMMATE_TRANSITIONS',
  },
  {
    id: 'agentRun',
    rules: AGENT_RUN_TRANSITIONS as Rules,
    states: ['running', 'cancel_requested', 'completed', 'failed'],
    terminalStates: ['completed', 'failed'],
    sourceFile:
      'packages/tool-agent/src/tool-agent/AgentTool/AgentRunLedger.ts',
    exportName: 'AGENT_RUN_TRANSITIONS',
  },
  {
    id: 'agentRunPersisted',
    rules: PERSISTED_RUN_TRANSITIONS as Rules,
    states: ['running', 'cancel_requested', 'completed', 'failed', 'unknown'],
    terminalStates: ['completed', 'failed', 'unknown'],
    sourceFile: 'packages/tool-agent/src/tool-agent/AgentTool/AgentRunStore.ts',
    exportName: 'PERSISTED_RUN_TRANSITIONS',
  },
  {
    id: 'officeCliInstall',
    rules: OFFICE_CLI_INSTALL_TRANSITIONS_CORE as Rules,
    states: ['idle', 'running', 'completed', 'failed'],
    terminalStates: [],
    sourceFile:
      'packages/office/src/office/doc/installation/OfficeCliInstallService.ts',
    exportName: 'OFFICE_CLI_INSTALL_TRANSITIONS',
  },
  {
    id: 'officeCliInstallDoc',
    rules: OFFICE_CLI_INSTALL_TRANSITIONS_DOC as Rules,
    states: ['idle', 'running', 'completed', 'failed'],
    terminalStates: [],
    sourceFile:
      'packages/office-doc/src/office-doc/installation/OfficeCliInstallService.ts',
    exportName: 'OFFICE_CLI_INSTALL_TRANSITIONS',
  },
];

describe('P2 批次 2：剩余 21 条 to-migrate 收口', () => {
  for (const c of CASES) {
    test(`${c.id}：规则表自洽 + 目录登记完整`, () => {
      expect(Object.keys(c.rules)).toEqual(c.states);
      for (const [from, targets] of Object.entries(c.rules)) {
        for (const to of targets) {
          expect(c.states, `${from}→${to} 目标未登记`).toContain(to);
        }
        if (!c.terminalStates.includes(from)) {
          expect(targets.length, `${from} 非终态无出边`).toBeGreaterThan(0);
        }
      }
      const entry = STATE_MACHINES.find((m) => m.id === c.id);
      expect(entry).toBeDefined();
      expect(entry!.sourceFile).toBe(c.sourceFile);
      expect(entry!.states).toEqual(c.states);
      expect(entry!.terminalStates).toEqual(c.terminalStates);
      expect(entry!.transitionRules).toEqual({
        module: c.sourceFile,
        exportName: c.exportName,
      });
    });
  }

  test('WeixinCliManager 创建即注册状态机（wechat:cli:*）', () => {
    const mgr = WeixinCliManager.getInstance();
    const machine = (
      mgr as unknown as { getStateMachine: () => StateMachine<string> }
    ).getStateMachine();
    expect(mgr.state).toBe('idle');
    expect(machine.getState()).toBe('idle');
    const reg = StateMachineRegistry.getInstance();
    expect(
      reg
        .listActive()
        .some((id) => id.startsWith('wechat:cli:') && reg.find(id) === machine)
    ).toBe(true);
  });

  test('WorkbenchExtensionHost 目录/转移表可用（empty host 无副作用）', () => {
    const host = new WorkbenchExtensionHost();
    expect(host.list()).toEqual([]);
    expect((WORKBENCH_EXTENSION_TRANSITIONS as Rules).installed).toContain(
      'enabled'
    );
  });
});
