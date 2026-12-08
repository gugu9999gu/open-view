// Admin: role-gated live task stream.
import { getSession, navigate, renderNav } from '../client/nav.js';
import { createStream } from '../client/stream.js';

renderNav([
  { label: 'Home', href: '/', go: () => navigate('/') },
  { label: 'Settings', href: '/settings', go: () => navigate('/settings') },
  { label: 'Admin', href: '/admin', go: () => navigate('/admin') },
]);

const session = await getSession();
if (session?.role !== 'admin') {
  navigate('/login');
} else {
  const app = document.getElementById('app');
  app.innerHTML = '<h1>Operations</h1><div data-stream></div>';
  createStream(app.querySelector('[data-stream]')).start();
}
