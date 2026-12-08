// Demo sign-in: picks a role stored in a local cookie (no real accounts).
import { navigate, renderNav } from '../client/nav.js';

renderNav([
  { label: 'Home', href: '/', go: () => navigate('/') },
  { label: 'Sign in', href: '/login', go: () => navigate('/login') },
]);

const app = document.getElementById('app');
app.innerHTML = `
  <section class="panel">
    <h2>Sign in</h2>
    <p class="muted">Choose a demo role.</p>
    <div class="actions">
      <button type="button" data-role="user">Continue as user</button>
      <button type="button" data-role="admin">Continue as admin</button>
      <button type="button" data-role="anon">Sign out</button>
    </div>
  </section>`;

app.querySelector('.actions').addEventListener('click', async (e) => {
  const choice = e.target.closest('[data-role]')?.dataset.role;
  if (!choice) return;
  await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role: choice }) });
  if (choice === 'admin') navigate('/admin');
  else if (choice === 'user') navigate('/settings');
  else navigate('/');
});
