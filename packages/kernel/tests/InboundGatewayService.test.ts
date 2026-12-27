import { describe, expect, it } from 'bun:test';

import { DIContainer } from '../src/core/di/DIContainer';
import {
  registerInboundGatewaySpi,
  resolveInboundGateway,
  type InboundEnvelopeDto,
} from '../src/core/spi/InboundGatewayService';

describe('InboundGatewayService SPI 转发', () => {
  it('未注册时返回未注册裁决，注册后转发 envelope 并返回实现裁决', async () => {
    const envelope: InboundEnvelopeDto = {
      sessionId: 's1',
      messageId: 'm1',
      platform: 'test',
      payload: { type: 'text', content: 'hi' },
      sender: { platform: 'test', userId: 'u1' },
      receivedAt: Date.now(),
    };

    const before = await resolveInboundGateway().route(envelope);
    expect(before).toEqual({
      accepted: false,
      reason: 'inbound gateway not registered',
    });

    const container = new DIContainer();
    const received: InboundEnvelopeDto[] = [];
    await registerInboundGatewaySpi(container, {
      route: async (env) => {
        received.push(env);
        return { accepted: true, sessionId: env.sessionId };
      },
    });

    const verdict = await resolveInboundGateway().route(envelope);
    expect(received).toEqual([envelope]);
    expect(verdict).toEqual({ accepted: true, sessionId: 's1' });
  });
});
