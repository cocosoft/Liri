const PASSKEY_HELPERS = `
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
    return btoa(binary).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  }
  async function postJson(url, body) {
    const response = await fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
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
  function showPasskeyError(error) {
    const box = document.getElementById('passkey-error');
    if (box) {
      box.textContent = error instanceof Error ? error.message : 'Passkey failed';
    }
  }
  function redirectAfterLogin() {
    const field = document.querySelector('input[name="return_to"]');
    const target = field && field.value ? field.value : '/';
    window.location.assign(target);
  }
  function requirePasskeySupport() {
    if (!window.PublicKeyCredential || !navigator.credentials) {
      throw new Error('This browser does not support passkeys');
    }
  }
`;

export function passkeyLoginScript(): string {
  return `<script>
(() => {
${PASSKEY_HELPERS}
  const button = document.getElementById('passkey-login');
  if (!button) return;
  button.addEventListener('click', async (event) => {
    event.preventDefault();
    try {
      requirePasskeySupport();
      const emailField = document.querySelector('input[name="email"]');
      const email = emailField ? emailField.value.trim() : '';
      if (!email) {
        throw new Error('Enter your email first');
      }
      const options = await postJson('/v1/auth/passkeys/login/options', { email });
      if (!options.allowCredentials || options.allowCredentials.length === 0) {
        throw new Error('No passkey is registered for this account');
      }
      const credential = await navigator.credentials.get({
        publicKey: {
          challenge: b64urlToBuffer(options.challenge),
          rpId: options.rpId,
          timeout: options.timeout,
          allowCredentials: options.allowCredentials.map((item) => ({
            type: item.type,
            id: b64urlToBuffer(item.id),
          })),
          userVerification: options.userVerification || 'preferred',
        },
      });
      if (!credential) throw new Error('Passkey sign-in was cancelled');
      await postJson('/v1/auth/passkeys/login', {
        credential_id: bufferToB64url(credential.rawId),
        client_data_json: bufferToB64url(credential.response.clientDataJSON),
        authenticator_data: bufferToB64url(credential.response.authenticatorData),
        signature: bufferToB64url(credential.response.signature),
      });
      redirectAfterLogin();
    } catch (error) {
      showPasskeyError(error);
    }
  });
})();
</script>`;
}

export function passkeyMfaScript(): string {
  return `<script>
(() => {
${PASSKEY_HELPERS}
  const button = document.getElementById('passkey-mfa');
  if (!button) return;
  button.addEventListener('click', async (event) => {
    event.preventDefault();
    try {
      requirePasskeySupport();
      const challengeField = document.querySelector('input[name="challenge_token"]');
      const challengeToken = challengeField ? challengeField.value : '';
      if (!challengeToken) {
        throw new Error('Password sign-in challenge is missing');
      }
      const options = await postJson('/v1/auth/passkeys/authentication/options', {
        challenge_token: challengeToken,
      });
      const credential = await navigator.credentials.get({
        publicKey: {
          challenge: b64urlToBuffer(options.challenge),
          rpId: options.rpId,
          timeout: options.timeout,
          allowCredentials: (options.allowCredentials || []).map((item) => ({
            type: item.type,
            id: b64urlToBuffer(item.id),
          })),
          userVerification: options.userVerification || 'preferred',
        },
      });
      if (!credential) throw new Error('Passkey verification was cancelled');
      await postJson('/v1/auth/passkeys/authentication/login', {
        challenge_token: challengeToken,
        credential_id: bufferToB64url(credential.rawId),
        client_data_json: bufferToB64url(credential.response.clientDataJSON),
        authenticator_data: bufferToB64url(credential.response.authenticatorData),
        signature: bufferToB64url(credential.response.signature),
      });
      redirectAfterLogin();
    } catch (error) {
      showPasskeyError(error);
    }
  });
})();
</script>`;
}
