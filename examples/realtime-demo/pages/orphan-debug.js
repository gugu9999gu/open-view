// Debug page that no other page links to.
import { navigate, renderNav } from '../client/nav.js';

renderNav([{ label: 'Home', href: '/', go: () => navigate('/') }]);

const app = document.getElementById('app');
app.innerHTML = '<section class="panel"><h2>Debug</h2><pre data-out></pre></section>';
app.querySelector('[data-out]').textContent = JSON.stringify({ userAgent: navigator.userAgent, time: new Date().toISOString() }, null, 2);
