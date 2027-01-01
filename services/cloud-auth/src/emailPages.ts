export function verifyEmailPageScript(): string {
  return `<script>
(() => {
  const status = document.getElementById('verify-status');
  function show(text) {
    if (status) status.textContent = text;
  }
  function tokenFromHash() {
    const params = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    return params.get('token') || '';
  }
  async function run() {
    const token = tokenFromHash();
    if (!token) {
      show('Missing verification token');
      return;
    }
    try {
      const response = await fetch('/v1/auth/email/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      let data = {};
      try { data = await response.json(); } catch (error) { data = {}; }
      if (!response.ok) {
        throw new Error(
          data && data.error && data.error.message
            ? data.error.message
            : 'Email verification failed'
        );
      }
      show('Email verified. You can now sign in.');
      window.history.replaceState(null, '', window.location.pathname);
    } catch (error) {
      show(error instanceof Error ? error.message : 'Email verification failed');
    }
  }
  void run();
})();
</script>`;
}

export function resetPasswordPageScript(): string {
  return `<script>
(() => {
  const form = document.getElementById('reset-form');
  const status = document.getElementById('reset-status');
  function show(text) {
    if (status) status.textContent = text;
  }
  function tokenFromHash() {
    const params = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    return params.get('token') || '';
  }
  if (!form) return;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const token = tokenFromHash();
    const passwordField = document.getElementById('new-password');
    if (!token) {
      show('Missing reset token');
      return;
    }
    try {
      const response = await fetch('/v1/auth/password/reset/confirm', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token,
          new_password: passwordField ? passwordField.value : '',
        }),
      });
      let data = {};
      try { data = await response.json(); } catch (error) { data = {}; }
      if (!response.ok) {
        throw new Error(
          data && data.error && data.error.message
            ? data.error.message
            : 'Password reset failed'
        );
      }
      form.reset();
      show('Password reset. You can now sign in with your new password.');
      window.history.replaceState(null, '', window.location.pathname);
    } catch (error) {
      show(error instanceof Error ? error.message : 'Password reset failed');
    }
  });
})();
</script>`;
}
