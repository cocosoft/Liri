export function accountPageScript(): string {
  return `<script>
(() => {
  const csrfField = document.getElementById('csrf-token');
  const csrfToken = csrfField ? csrfField.value : '';
  const status = document.getElementById('account-status');
  const jsonHeaders = {
    'content-type': 'application/json',
    'x-csrf-token': csrfToken,
  };
  function show(text) {
    if (status) status.textContent = text;
  }
  function setText(id, value) {
    const node = document.getElementById(id);
    if (node) node.textContent = value == null ? '' : String(value);
  }
  async function readJson(response) {
    let data = {};
    try { data = await response.json(); } catch (error) { data = {}; }
    if (!response.ok) {
      const message = data && data.error && data.error.message
        ? data.error.message
        : 'Request failed';
      throw new Error(message);
    }
    return data;
  }
  async function loadProfile() {
    const data = await readJson(
      await fetch('/v1/me', { credentials: 'same-origin' })
    );
    setText('account-email', data.user && data.user.email);
    setText('account-name', data.user && data.user.name);
    setText('account-tenant', data.activeTenantId);
    setText('account-role', data.role);
    setText(
      'account-memberships',
      Array.isArray(data.memberships) ? data.memberships.length : 0
    );
  }
  async function loadSessions() {
    const list = document.getElementById('sessions-list');
    if (!list) return;
    const data = await readJson(
      await fetch('/v1/auth/sessions', { credentials: 'same-origin' })
    );
    list.textContent = '';
    const sessions = Array.isArray(data.sessions) ? data.sessions : [];
    if (sessions.length === 0) {
      const item = document.createElement('li');
      item.textContent = 'No active OAuth sessions';
      list.appendChild(item);
      return;
    }
    for (const session of sessions) {
      const item = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = session.clientId + ' / ' + session.activeTenantId + (session.revokedAt ? ' (revoked)' : '');
      item.appendChild(label);
      if (!session.revokedAt) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Revoke';
        button.addEventListener('click', async () => {
          try {
            await readJson(
              await fetch('/v1/auth/sessions/' + encodeURIComponent(session.id), {
                method: 'DELETE',
                credentials: 'same-origin',
                headers: jsonHeaders,
                body: '{}',
              })
            );
            show('Session revoked');
            await loadSessions();
          } catch (error) {
            show(error instanceof Error ? error.message : 'Revoke failed');
          }
        });
        item.appendChild(button);
      }
      list.appendChild(item);
    }
  }
  function b64urlToBuffer(value) {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  }
  function bufferToB64url(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let index = 0; index < bytes.length; index += 1) {
      binary += String.fromCharCode(bytes[index]);
    }
    return btoa(binary).replace(\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  }
  async function loadPasskeys() {
    const list = document.getElementById('passkeys-list');
    if (!list) return;
    const data = await readJson(
      await fetch('/v1/auth/passkeys', { credentials: 'same-origin' })
    );
    list.textContent = '';
    const passkeys = Array.isArray(data.passkeys) ? data.passkeys : [];
    if (passkeys.length === 0) {
      const item = document.createElement('li');
      item.textContent = 'No passkeys registered';
      list.appendChild(item);
      return;
    }
    for (const passkey of passkeys) {
      const item = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = (passkey.name || 'Passkey') + ' / ' + passkey.id.slice(0, 12);
      item.appendChild(label);
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Remove';
      button.addEventListener('click', async () => {
        try {
          await readJson(
            await fetch('/v1/auth/passkeys/' + encodeURIComponent(passkey.id), {
              method: 'DELETE',
              credentials: 'same-origin',
              headers: jsonHeaders,
              body: '{}',
            })
          );
          show('Passkey removed');
          await loadPasskeys();
        } catch (error) {
          show(error instanceof Error ? error.message : 'Remove failed');
        }
      });
      item.appendChild(button);
      list.appendChild(item);
    }
  }
  const addPasskeyButton = document.getElementById('add-passkey');
  if (addPasskeyButton) {
    addPasskeyButton.addEventListener('click', async () => {
      try {
        if (!window.PublicKeyCredential || !navigator.credentials) {
          throw new Error('This browser does not support passkeys');
        }
        const options = await readJson(
          await fetch('/v1/auth/passkeys/registration/options', {
            method: 'POST',
            credentials: 'same-origin',
            headers: jsonHeaders,
            body: '{}',
          })
        );
        const credential = await navigator.credentials.create({
          publicKey: {
            challenge: b64urlToBuffer(options.challenge),
            rp: options.rp,
            user: {
              id: b64urlToBuffer(options.user.id),
              name: options.user.name,
              displayName: options.user.displayName,
            },
            pubKeyCredParams: options.pubKeyCredParams,
            timeout: options.timeout,
            attestation: options.attestation,
            authenticatorSelection: options.authenticatorSelection,
          },
        });
        if (!credential) throw new Error('Passkey registration was cancelled');
        await readJson(
          await fetch('/v1/auth/passkeys/registration/verify', {
            method: 'POST',
            credentials: 'same-origin',
            headers: jsonHeaders,
            body: JSON.stringify({
              credential_id: bufferToB64url(credential.rawId),
              client_data_json: bufferToB64url(credential.response.clientDataJSON),
              attestation_object: bufferToB64url(credential.response.attestationObject),
              transports: 'internal',
              name: 'Account page passkey',
            }),
          })
        );
        show('Passkey added');
        await loadPasskeys();
      } catch (error) {
        show(error instanceof Error ? error.message : 'Passkey registration failed');
      }
    });
  }
  const form = document.getElementById('password-form');
  if (form) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const currentField = document.getElementById('current-password');
      const newField = document.getElementById('new-password');
      try {
        await readJson(
          await fetch('/v1/auth/password/change', {
            method: 'POST',
            credentials: 'same-origin',
            headers: jsonHeaders,
            body: JSON.stringify({
              current_password: currentField ? currentField.value : '',
              new_password: newField ? newField.value : '',
            }),
          })
        );
        show('Password changed. Please sign in again.');
        form.reset();
      } catch (error) {
        show(error instanceof Error ? error.message : 'Password change failed');
      }
    });
  }
  const logoutButton = document.getElementById('logout');
  if (logoutButton) {
    logoutButton.addEventListener('click', async () => {
      try {
        await fetch('/v1/auth/logout', {
          method: 'POST',
          credentials: 'same-origin',
          headers: jsonHeaders,
          body: '{}',
        });
      } catch (error) {
        // 无论远端结果如何都回到登录页。
      }
      window.location.assign('/login');
    });
  }
  Promise.all([loadProfile(), loadSessions(), loadPasskeys()]).catch((error) => {
    show(error instanceof Error ? error.message : 'Failed to load account');
  });
})();
</script>`;
}
