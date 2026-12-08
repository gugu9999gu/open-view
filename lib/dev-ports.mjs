// The project's own dev-server ports, read from its config; shared by the launcher and the Studio.
import fs from 'node:fs';
import path from 'node:path';
import { detectMobileProject } from './mobile-detector.mjs';

const readJson = (project, file) => { try { return JSON.parse(fs.readFileSync(path.join(project, file), 'utf8')); } catch { return null; } };

export function mobilePortHints(project, detection = detectMobileProject(project)) {
  if (!detection?.detected) return { web: [], metro: null };
  const web = [];
  const stacks = detection.stacks || [];
  if (detection.webPreview?.kind === 'expo-web') {
    web.push(8081, 19006);
  }
  if (stacks.some((s) => s.id === 'ionic')) {
    web.push(8100);
  }
  if (detection.webPreview?.kind === 'capacitor-dev' && Number.isInteger(detection.webPreview.defaultPort)) {
    web.push(detection.webPreview.defaultPort);
  }
  const metro = detection.metro?.expected ? (detection.metro.port || 8081) : null;
  return { web: [...new Set(web)], metro };
}

function envPortHints(project) {
  const ports = [];
  for (const f of ['.env.development.local', '.env.local', '.env.development', '.env']) {
    let text = '';
    try { text = fs.readFileSync(path.join(project, f), 'utf8'); } catch { continue; }
    for (const m of text.matchAll(/^\s*(?:export\s+)?PORT\s*=\s*["']?(\d{2,5})["']?/gm)) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n >= 1024 && n <= 65535) ports.push(n);
    }
  }
  return ports;
}

// Ports the project itself names (.claude/launch.json, package.json dev/start scripts, .env PORT), most specific first.
export function configuredPorts(project) {
  const ports = [];
  for (const c of readJson(project, '.claude/launch.json')?.configurations || []) if (Number.isInteger(c.port)) ports.push(c.port);
  const pkg = readJson(project, 'package.json') || {};
  for (const script of [pkg.scripts?.dev, pkg.scripts?.start].filter(Boolean)) {
    const m = String(script).match(/(?:-p|--port)[ =](\d{2,5})/);
    if (m) ports.push(Number(m[1]));
  }
  ports.push(...envPortHints(project));
  return [...new Set(ports)];
}

// Probing generic ports only when the project names none keeps a Studio from attaching to another project's server.
export function candidatePorts(project) {
  const named = configuredPorts(project);
  if (named.length) return named;
  const pkg = readJson(project, 'package.json') || {};
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const ports = [];
  const mobileHints = mobilePortHints(project);
  if (mobileHints.web.length) ports.push(...mobileHints.web);
  if (deps.vite || deps['@sveltejs/kit'] || deps['@react-router/dev']) ports.push(5173);
  if (deps.astro) ports.push(4321);
  if (deps['@angular/core']) ports.push(4200);
  if (deps.next || deps['react-scripts'] || deps.nuxt || deps['@remix-run/dev']) ports.push(3000);
  if (deps.storybook) ports.push(6006);
  ports.push(3000, 5173, 3001, 8080, 8000, 4200);
  return [...new Set(ports)];
}
