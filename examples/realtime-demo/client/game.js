// Canvas 2D tower defense simulation (60fps requestAnimationFrame).
import { rt } from './nav.js';

const W = 960;
const H = 540;
const PATH = [[0, 90], [260, 90], [260, 300], [560, 300], [560, 120], [800, 120], [800, 440], [W, 440]];
const TYPES = {
  grunt: { hp: 30, speed: 60, color: '#f5b84b', reward: 5 },
  runner: { hp: 16, speed: 115, color: '#5aa9ff', reward: 4 },
  tank: { hp: 140, speed: 32, color: '#ff6b6b', reward: 15 },
};
const TOWER_COST = 50;
const WAVE_GAP_S = 8;

const segLens = PATH.slice(1).map(([x, y], i) => Math.hypot(x - PATH[i][0], y - PATH[i][1]));
const PATH_LEN = segLens.reduce((a, b) => a + b, 0);

function pointAt(dist) {
  let d = dist;
  for (let i = 0; i < segLens.length; i++) {
    if (d <= segLens[i]) {
      const t = d / segLens[i];
      return [PATH[i][0] + (PATH[i + 1][0] - PATH[i][0]) * t, PATH[i][1] + (PATH[i + 1][1] - PATH[i][1]) * t];
    }
    d -= segLens[i];
  }
  return PATH[PATH.length - 1];
}

export function createGame(canvas, hud) {
  const ctx = canvas.getContext('2d');
  canvas.width = W;
  canvas.height = H;
  const game = {
    wave: 0,
    waveState: 'countdown',
    waveTimeLeft: 3,
    gold: 120,
    score: 0,
    baseHp: 20,
    enemies: [],
    towers: [{ x: 180, y: 190, cd: 0 }, { x: 420, y: 220, cd: 0 }, { x: 680, y: 220, cd: 0 }],
    shots: [],
    swarm: [],
    toSpawn: [],
    spawnTimer: 0,
    nextId: 1,
  };
  window.demoGame = game;

  const api = rt();
  if (api) {
    api.watch('waveTimeLeft', () => Math.round(game.waveTimeLeft * 10) / 10);
    api.watch('waveState', () => game.waveState);
    api.watch('gold', () => game.gold);
    api.watch('baseHp', () => game.baseHp);
    api.watch('score', () => game.score);
    api.watch('enemies', () => game.enemies.map((e) => ({
      id: e.id, type: e.type, hp: Math.round(e.hp), maxHp: e.maxHp, x: Math.round(e.x), y: Math.round(e.y), progress: Math.round((e.dist / PATH_LEN) * 1000) / 1000,
    })));
    api.watch('swarm', () => game.swarm, { maxItems: 12, groupBy: 'type' });
  }

  function startWave() {
    game.wave += 1;
    game.waveState = 'spawning';
    const n = 5 + game.wave * 2;
    game.toSpawn = Array.from({ length: n }, (_, i) => (i % 7 === 6 ? 'tank' : i % 3 === 2 ? 'runner' : 'grunt'));
    game.spawnTimer = 0;
  }

  function spawn(type) {
    const def = TYPES[type];
    const hp = def.hp * (1 + game.wave * 0.12);
    const enemy = { id: `e${game.nextId++}`, type, hp, maxHp: Math.round(hp), dist: 0, x: PATH[0][0], y: PATH[0][1], ev: null };
    enemy.ev = api ? api.event('enemy_spawn', { id: enemy.id, type, wave: game.wave }) : null;
    game.enemies.push(enemy);
  }

  function update(dt) {
    if (game.waveState === 'gameover') {
      game.waveTimeLeft -= dt;
      if (game.waveTimeLeft <= 0) reset();
      return;
    }
    if (game.waveState === 'countdown') {
      game.waveTimeLeft = Math.max(0, game.waveTimeLeft - dt);
      if (game.waveTimeLeft === 0) startWave();
    }
    if (game.waveState === 'spawning') {
      game.spawnTimer -= dt;
      if (game.spawnTimer <= 0 && game.toSpawn.length) {
        spawn(game.toSpawn.shift());
        game.spawnTimer = 0.7;
      }
      if (!game.toSpawn.length) game.waveState = 'fighting';
    }
    for (const e of game.enemies) {
      e.dist += TYPES[e.type].speed * dt;
      [e.x, e.y] = pointAt(e.dist);
    }
    const leaked = game.enemies.filter((e) => e.dist >= PATH_LEN);
    if (leaked.length) {
      game.baseHp = Math.max(0, game.baseHp - leaked.length);
      game.enemies = game.enemies.filter((e) => e.dist < PATH_LEN);
    }
    for (const t of game.towers) {
      t.cd -= dt;
      if (t.cd > 0) continue;
      const target = game.enemies.find((e) => Math.hypot(e.x - t.x, e.y - t.y) < 150);
      if (target) {
        game.shots.push({ x: t.x, y: t.y, target, speed: 420 });
        t.cd = 0.45;
      }
    }
    for (const s of game.shots) {
      const dx = s.target.x - s.x;
      const dy = s.target.y - s.y;
      const d = Math.hypot(dx, dy);
      if (d < 8) {
        s.done = true;
        s.target.hp -= 9;
        if (api) api.event('damage', { id: s.target.id, amount: 9, hpLeft: Math.max(0, Math.round(s.target.hp)) }, { cause: s.target.ev });
        continue;
      }
      s.x += (dx / d) * s.speed * dt;
      s.y += (dy / d) * s.speed * dt;
    }
    game.shots = game.shots.filter((s) => !s.done && s.target.hp > 0 && game.enemies.includes(s.target));
    for (const e of game.enemies) {
      if (e.hp <= 0) {
        game.gold += TYPES[e.type].reward;
        game.score += 10;
        if (api) api.event('enemy_killed', { id: e.id, type: e.type }, { cause: e.ev });
      }
    }
    game.enemies = game.enemies.filter((e) => e.hp > 0);
    if (game.waveState === 'fighting' && !game.enemies.length) {
      game.waveState = 'countdown';
      game.waveTimeLeft = WAVE_GAP_S;
    }
    if (game.baseHp === 0) {
      game.waveState = 'gameover';
      game.waveTimeLeft = 3;
    }
    for (const u of game.swarm) {
      u.a += u.w * dt;
      u.x = W / 2 + Math.cos(u.a) * u.r;
      u.y = H / 2 + Math.sin(u.a) * u.r * 0.5;
    }
  }

  function reset() {
    Object.assign(game, { wave: 0, waveState: 'countdown', waveTimeLeft: 3, gold: 120, score: 0, baseHp: 20, enemies: [], shots: [], toSpawn: [] });
    game.towers = game.towers.slice(0, 3);
  }

  function draw() {
    ctx.clearRect(0, 0, W, H);
    ctx.strokeStyle = '#2a2f3a';
    ctx.lineWidth = 26;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    PATH.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.stroke();
    ctx.fillStyle = 'rgba(154,163,178,0.35)';
    for (const u of game.swarm) ctx.fillRect(u.x - 1, u.y - 1, 2, 2);
    for (const t of game.towers) {
      ctx.fillStyle = '#46c37b';
      ctx.fillRect(t.x - 10, t.y - 10, 20, 20);
    }
    for (const e of game.enemies) {
      ctx.fillStyle = TYPES[e.type].color;
      ctx.beginPath();
      ctx.arc(e.x, e.y, e.type === 'tank' ? 11 : 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#ff6b6b';
      ctx.fillRect(e.x - 10, e.y - 16, 20, 3);
      ctx.fillStyle = '#46c37b';
      ctx.fillRect(e.x - 10, e.y - 16, 20 * Math.max(0, e.hp / e.maxHp), 3);
    }
    ctx.fillStyle = '#e6e8ee';
    for (const s of game.shots) ctx.fillRect(s.x - 2, s.y - 2, 4, 4);
    if (game.waveState === 'gameover') {
      ctx.fillStyle = 'rgba(0,0,0,0.6)';
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#e6e8ee';
      ctx.font = '28px system-ui';
      ctx.fillText('Base destroyed — restarting', W / 2 - 170, H / 2);
    }
    hud.wave.textContent = String(game.wave);
    hud.timer.textContent = game.waveState === 'countdown' ? `${game.waveTimeLeft.toFixed(1)}s` : game.waveState;
    hud.gold.textContent = String(game.gold);
    hud.score.textContent = String(game.score);
    hud.base.textContent = String(game.baseHp);
    hud.count.textContent = String(game.enemies.length);
  }

  canvas.addEventListener('click', (e) => {
    if (game.gold < TOWER_COST) return;
    const r = canvas.getBoundingClientRect();
    game.towers.push({ x: ((e.clientX - r.left) / r.width) * W, y: ((e.clientY - r.top) / r.height) * H, cd: 0 });
    game.gold -= TOWER_COST;
  });

  let last = performance.now();
  let running = false;
  function frame(now) {
    if (!running) return;
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    if (api && typeof api.span === 'function') api.span('game.update', () => update(dt));
    else update(dt);
    draw();
    requestAnimationFrame(frame);
  }

  return {
    start() {
      if (running) return;
      running = true;
      last = performance.now();
      requestAnimationFrame(frame);
    },
    stop() {
      running = false;
    },
    setStress(on) {
      const kinds = ['drone', 'scout', 'hauler'];
      game.swarm = on
        ? Array.from({ length: 300 }, (_, i) => ({ id: `s${i}`, type: kinds[i % 3], a: Math.random() * Math.PI * 2, r: 40 + Math.random() * 230, w: 0.3 + Math.random(), x: 0, y: 0 }))
        : [];
    },
  };
}
