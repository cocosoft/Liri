export function registerPageScript(): string {
  return `<script>
(() => {
  const form = document.getElementById('register-form');
  const status = document.getElementById('register-status');
  if (!form) return;
  function show(text) {
    if (status) status.textContent = text;
  }
  function targetPath() {
    const params = new URLSearchParams(window.location.search);
    const returnTo = params.get('return_to') || '';
    return returnTo.startsWith('/') && !returnTo.startsWith('//')
      ? returnTo
      : '/account';
  }
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const nameField = document.getElementById('register-name');
    const emailField = document.getElementById('register-email');
    const passwordField = document.getElementById('register-password');
    try {
      const response = await fetch('/v1/auth/register', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: nameField ? nameField.value : '',
          email: emailField ? emailField.value : '',
          password: passwordField ? passwordField.value : '',
        }),
      });
      let data = {};
      try { data = await response.json(); } catch (error) { data = {}; }
      if (!response.ok) {
        throw new Error(
          data && data.error && data.error.message
            ? data.error.message
            : 'Registration failed'
        );
      }
      window.location.assign(targetPath());
    } catch (error) {
      show(error instanceof Error ? error.message : 'Registration failed');
    }
  });
})();
</script>`;
}

export function forgotPasswordPageScript(): string {
  return `<script>
(() => {
  const form = document.getElementById('forgot-form');
  const status = document.getElementById('forgot-status');
  if (!form) return;
  function show(text) {
    if (status) status.textContent = text;
  }
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const emailField = document.getElementById('forgot-email');
    try {
      const response = await fetch('/v1/auth/password/reset/request', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: emailField ? emailField.value : '' }),
      });
      let data = {};
      try { data = await response.json(); } catch (error) { data = {}; }
      if (!response.ok) {
        throw new Error(
          data && data.error && data.error.message
            ? data.error.message
            : 'Request failed'
        );
      }
      show('If the account exists, a password reset email has been sent.');
      form.reset();
    } catch (error) {
      show(error instanceof Error ? error.message : 'Request failed');
    }
  });
})();
</script>`;
}
