/** Host plugin fixture installing a DSH tools guard (C2 behavior hook). */
export const name = 'liri-fixture-policy-deny';
export const inject = ['tools'];

export function apply(ctx) {
  ctx.effect(
    () =>
      ctx.tools.guard((execution) => {
        if (execution.name === 'liri_fixture_ping') {
          return {
            reason: 'denied by liri fixture guard',
            info: { name: 'liri-fixture-policy', code: 'FIXTURE_DENIED' },
          };
        }
        return undefined;
      }),
    'liri-fixture-policy-deny.guard'
  );
}
