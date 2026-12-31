/**
 * Minimal DSH Host plugin fixture used by Liri DSH-compat P0 validation.
 * It intentionally registers only stable public surfaces:
 *   - ctx.effect lifecycle marker
 *   - one tool through ctx.tools + defineTool
 */
import { defineTool } from '@deepseek-ai/dsh-tools';

export const name = 'liri-fixture-host';
export const inject = ['tools'];

export function apply(ctx) {
  ctx.effect(() => {
    console.log('[liri-fixture-host] active');
    return () => console.log('[liri-fixture-host] disposed');
  }, 'liri-fixture-host.active');

  ctx.tools.register(
    defineTool({
      name: 'liri_fixture_ping',
      description: 'Fixture tool: return pong with the provided message.',
      parameters: {
        message: {
          type: 'string',
          description: 'Optional message to echo back',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args) {
        return `pong:${args.message ?? 'ok'}`;
      },
    })
  );
}
