window.__ModuleLoader__.load({
  id: '@fangjunjie/ssh-mcp-server',
  factory(require) {
    const React = require('react');

    const PANEL_ID = 'ssh-console';
    const DEFAULT_BASE = 'http://127.0.0.1:3000/';
    const STORAGE_KEY = 'sshConsole.consoleUrl';

    function storedBase() {
      try {
        return (typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_KEY)) || DEFAULT_BASE;
      } catch {
        return DEFAULT_BASE;
      }
    }

    function SshIcon({ size = 18 }) {
      return React.createElement(
        'svg',
        { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
        React.createElement('rect', {
          x: 3, y: 4, width: 18, height: 16, rx: 3,
          stroke: 'currentColor', strokeWidth: 1.6,
        }),
        React.createElement('path', {
          d: 'M7 9l3 3-3 3', stroke: 'currentColor', strokeWidth: 1.6,
          strokeLinecap: 'round', strokeLinejoin: 'round',
        }),
        React.createElement('path', {
          d: 'M13 15h4', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round',
        }),
      );
    }

    const probeStyle = {
      display: 'grid', gap: '10px', alignContent: 'start', justifyItems: 'start',
      padding: '32px', maxWidth: '520px', color: 'var(--dsw-alias-label-primary, #1f2329)',
      fontSize: '13px',
    };
    const inputStyle = {
      font: 'inherit', fontSize: '13px', color: 'inherit', background: 'transparent',
      border: '1px solid var(--dsw-alias-border-l1, #e5e7eb)',
      borderRadius: 'var(--dsw-radius-md, 8px)', padding: '7px 9px', width: '360px',
    };
    const buttonStyle = {
      font: 'inherit', fontSize: '12px', cursor: 'pointer', fontWeight: 500,
      color: 'var(--dsw-alias-bg-base, #fff)',
      background: 'var(--dsw-alias-label-primary, #1f2329)',
      border: '1px solid transparent', borderRadius: 'var(--dsw-radius-md, 8px)',
      padding: '7px 12px',
    };

    /** The panel is the console itself; the service owns all device state. */
    function SshConsolePage() {
      const [base, setBase] = React.useState(storedBase);
      const [status, setStatus] = React.useState('checking');
      const [draft, setDraft] = React.useState(storedBase());

      const probe = React.useCallback((url) => {
        setStatus('checking');
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2500);
        fetch(url.replace(/\/+$/, '') + '/api/health', { signal: controller.signal })
          .then((response) => setStatus(response.ok ? 'ok' : 'down'))
          .catch(() => setStatus('down'))
          .finally(() => clearTimeout(timer));
      }, []);

      React.useEffect(() => { probe(base); }, [base, probe]);

      const apply = (event) => {
        event.preventDefault();
        const next = draft.trim();
        if (!next) return;
        try {
          localStorage.setItem(STORAGE_KEY, next);
        } catch {
          /* ignore */
        }
        setBase(next);
      };

      if (status === 'down') {
        return React.createElement('form', { style: probeStyle, onSubmit: apply },
          React.createElement('strong', { style: { fontSize: '14px' } }, '连不上 SSH 控制台'),
          React.createElement('div', { style: { color: 'var(--dsw-alias-label-secondary, #6b7280)' } },
            '服务没有在 ', React.createElement('code', null, base), ' 响应。它可能换了端口或被停掉了。'),
          React.createElement('input', {
            style: inputStyle, value: draft,
            onChange: (event) => setDraft(event.target.value),
            placeholder: 'http://127.0.0.1:3000/',
          }),
          React.createElement('div', { style: { display: 'flex', gap: '8px' } },
            React.createElement('button', { type: 'submit', style: buttonStyle }, '改用这个地址'),
            React.createElement('button', {
              type: 'button', style: { ...buttonStyle, background: 'transparent', color: 'inherit', border: '1px solid var(--dsw-alias-border-l1, #e5e7eb)' },
              onClick: () => probe(base),
            }, '重试')));
      }

      return React.createElement(
        'div',
        {
          style: {
            position: 'relative', display: 'flex', flexDirection: 'column',
            width: '100%', height: '100%', minHeight: '70vh',
            background: '#0f1115', overflow: 'hidden',
          },
        },
        React.createElement('iframe', {
          src: base,
          title: 'SSH 设备管理',
          style: { flex: '1 1 auto', width: '100%', height: '100%', border: 0, display: 'block', background: '#0f1115' },
        }),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: PANEL_ID }, SshConsolePage));
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: PANEL_ID, order: 10, label: () => 'SSH 设备' },
            SshIcon,
          ));
      },
    };
  },
});
