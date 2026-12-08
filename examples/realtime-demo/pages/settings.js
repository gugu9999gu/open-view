// Settings: any signed-in user.
import { getSession, navigate, renderNav } from '../client/nav.js';

renderNav([
  { label: 'Home', href: '/', go: () => navigate('/') },
  { label: 'Settings', href: '/settings', go: () => navigate('/settings') },
  { label: 'Admin', href: '/admin', go: () => navigate('/admin') },
]);

const session = await getSession();
if (!session) {
  navigate('/login');
} else {
  const app = document.getElementById('app');
  app.innerHTML = `
    <section class="panel">
      <h2>Settings</h2>
      <p>Signed in as <b data-role></b>.</p>
      <label class="check"><input type="checkbox" checked> Show wave countdown</label>
    </section>`;
  app.querySelector('[data-role]').textContent = session.role;
}
