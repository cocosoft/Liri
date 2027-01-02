/**
 * DT-3：旧 feature() 别名 shim 只保留仍有生产消费者的名称。
 * 零引用别名（COORDINATOR_MODE / VOICE_MODE / COMMAND_PIPELINE / PRO_VIDEO_GENERATION /
 * PRO_OFFICE_SUITE / PRO_PDCA_FULL / PRO_SECURITY_SUITE）不再出现在 shim 映射中。
 */
import { describe, expect, it } from 'bun:test';
import { getFeatureList } from '@openliri/infra/featureflags';

describe('DT-3 legacy feature 别名清理', () => {
  it('旧 shim 只暴露仍有消费者的 7 个别名', () => {
    const names = getFeatureList()
      .map((item) => item.name)
      .sort();
    expect(names).toEqual(
      [
        'BRIDGE_MODE',
        'DAEMON',
        'KAIROS',
        'MCP_OAUTH',
        'PRO_SWARM',
        'PROACTIVE',
        'TEAMMEM',
      ].sort()
    );
  });
});
