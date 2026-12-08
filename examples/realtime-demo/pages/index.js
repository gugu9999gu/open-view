// Home: switch between the canvas simulation and the live stream.
import { navigate, renderNav } from '../client/nav.js';
import { createGame } from '../client/game.js';
import { createStream } from '../client/stream.js';

renderNav([
  { label: 'Home', href: '/', go: () => navigate('/') },
  { label: 'Settings', href: '/settings', go: () => navigate('/settings') },
  { label: 'Admin', href: '/admin', go: () => navigate('/admin') },
  { label: 'Sign in', href: '/login', go: () => navigate('/login') },
]);

const app = document.getElementById('app');
app.innerHTML = `
  <div class="toggle" role="group" aria-label="Mode">
    <button type="button" data-mode="game" aria-pressed="true">Tower defense</button>
    <button type="button" data-mode="stream" aria-pressed="false">Live stream</button>
  </div>
  <section data-view="game">
    <div class="hud">
      <span>Wave <b data-hud="wave">0</b></span>
      <span>Next wave <b data-hud="timer">-</b></span>
      <span>Gold <b data-hud="gold">0</b></span>
      <span>Score <b data-hud="score">0</b></span>
      <span>Base HP <b data-hud="base">0</b></span>
      <span>Enemies <b data-hud="count">0</b></span>
      <label class="check"><input type="checkbox" data-stress> High entity stress (300 units)</label>
    </div>
    <canvas aria-label="Tower defense field. Click to place a tower for 50 gold."></canvas>
  </section>
  <section data-view="stream" hidden></section>`;

const hud = Object.fromEntries([...app.querySelectorAll('[data-hud]')].map((el) => [el.dataset.hud, el]));
const game = createGame(app.querySelector('canvas'), hud);
const stream = createStream(app.querySelector('[data-view="stream"]'));

function setMode(mode) {
  for (const btn of app.querySelectorAll('[data-mode]')) btn.setAttribute('aria-pressed', String(btn.dataset.mode === mode));
  for (const view of app.querySelectorAll('[data-view]')) view.hidden = view.dataset.view !== mode;
  if (mode === 'game') {
    stream.stop();
    game.start();
  } else {
    game.stop();
    stream.start();
  }
}

app.querySelector('.toggle').addEventListener('click', (e) => {
  const mode = e.target.closest('[data-mode]')?.dataset.mode;
  if (mode) setMode(mode);
});
app.querySelector('[data-stress]').addEventListener('change', (e) => game.setStress(e.target.checked));
setMode(new URLSearchParams(location.search).get('mode') === 'stream' ? 'stream' : 'game');
