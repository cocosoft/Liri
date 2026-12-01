/**
 * 测试期 channels → service 端口接线（2026-12-01，packages 独立化 P2）
 *
 * 生产由 `app/src/entrypoints/spiWiring.ts` 注入；测试不走启动装配，
 * 这里按同一映射注册一次，使 channels 的行为与端口化之前**逐字一致**
 * （否则 `getChannelServicePorts()` 会 fail-closed 抛错）。
 */
import { registerChannelServicePorts } from '@modules/channels/servicePorts';
import * as execution from '@openliri/service/execution';
import { inboxManager } from '@openliri/service/runtime/InboxManager';
import { resolveInboxApproval } from '@openliri/service/runtime/inboxApproval';
import { FileRegistry } from '@openliri/service/services/file/FileRegistry';

registerChannelServicePorts({
  execution: {
    getManager: execution.getExecutionManager,
    getSessionOwner: execution.getSessionOwner,
    emitDecision: execution.emitOwnershipDecision,
  },
  inbox: {
    resolveApproval: resolveInboxApproval,
    manager: () => inboxManager,
  },
  files: {
    registry: () => FileRegistry.getInstance(),
  },
});
