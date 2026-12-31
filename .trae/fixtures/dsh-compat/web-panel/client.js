window.__ModuleLoader__.load({
  id: '@liri-fixture/dsh-web-panel',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    function LiriFixtureBadge() {
      return h(
        'svg',
        {
          viewBox: '0 0 64 64',
          width: 40,
          height: 40,
          'aria-hidden': true,
          style: { display: 'block', pointerEvents: 'none' },
        },
        h('circle', { cx: 32, cy: 32, r: 24, fill: '#247bbf' })
      );
    }
    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            {
              name: 'conversation.composer.dock',
              id: 'liri-fixture-badge',
              order: 5,
            },
            LiriFixtureBadge
          )
        );
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register(
            {
              name: 'shell.overlay',
              id: 'liri-fixture-badge-overlay',
              order: 5,
            },
            LiriFixtureBadge
          )
        );
      },
    };
  },
});
