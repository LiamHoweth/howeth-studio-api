// Minimal staff sign-in page (docs/ELEVENWARD_STAFF_IDENTITY.md). The script is a
// separate same-origin file so the default Content-Security-Policy (script-src
// 'self') applies unchanged. It posts JSON; the session arrives as an HttpOnly
// cookie and the CSRF token as a readable cookie the console sends back.
export function staffSignInPage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex,nofollow">
  <title>Elevenward staff sign-in</title>
</head>
<body>
  <main>
    <h1>Elevenward staff sign-in</h1>
    <form id="staff-sign-in" novalidate>
      <p><label for="email">Email</label><br><input id="email" name="email" type="email" autocomplete="username" required></p>
      <p><label for="password">Password</label><br><input id="password" name="password" type="password" autocomplete="current-password" required minlength="12"></p>
      <p><label for="code">Authenticator code</label><br><input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required></p>
      <p><button type="submit">Sign in</button></p>
      <p id="status" role="status" aria-live="polite"></p>
    </form>
  </main>
  <script src="/v1/elevenward/staff/sign-in.js" defer></script>
</body>
</html>`;
}

export const staffSignInScript = `"use strict";
document.getElementById("staff-sign-in").addEventListener("submit", async (event) => {
  event.preventDefault();
  const status = document.getElementById("status");
  const form = event.currentTarget;
  status.textContent = "Signing in…";
  try {
    const response = await fetch("/v1/elevenward/staff/sessions", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: form.email.value, password: form.password.value, code: form.code.value })
    });
    form.password.value = "";
    form.code.value = "";
    if (response.status === 201) {
      status.textContent = "Signed in.";
      window.location.assign("/admin#/elevenward/overview");
      return;
    }
    status.textContent = response.status === 429 ? "Too many attempts. Wait 15 minutes." : "Sign-in failed. Check your email, password and code.";
  } catch {
    status.textContent = "Sign-in failed. Check your connection.";
  }
});
`;
