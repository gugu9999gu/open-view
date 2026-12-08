import crypto from 'node:crypto';

const norm = (p) => String(p || '').replace(/\\/g, '/');
const hash = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 12);

const LEVEL_RANK = { unknown: 0, public: 1, auth: 2, role: 3 };
const GUARD_MODULE_PATH_RE = /guard|auth|protect|middleware|layout|shell/i;
const CONFIDENCE_RANK = { none: 0, 'name-hint': 1, heuristic: 2, ast: 3 };

/** Normalizes dynamic segments ([id], [...slug], :id, {id}) into canonical :p tokens for matching. */
export function normalizePatternKey(pattern) {
  const s = String(pattern || '').trim();
  if (!s) return '';
  if (!s.startsWith('/')) return s;
  const clean = s.split('?')[0].split('#')[0].replace(/\/+$/, '') || '/';
  if (clean === '/') return '/';
  return (
    '/' +
    clean
      .slice(1)
      .split('/')
      .map((seg) => {
        if (/^\[\.\.\.[^/\]]+\]$/.test(seg) || seg === '*') return '*';
        if (/^\[[^/\]]+\]$/.test(seg) || /^:[^/]+$/.test(seg) || /^\{[^/}]+\}$/.test(seg)) return ':p';
        return seg;
      })
      .join('/')
  );
}

const isDynSegment = (seg) => /^\[[^/\]]+\]$/.test(seg) || /^:[^/]+$/.test(seg) || /^\{[^/}]+\}$/.test(seg);

/** Matches a concrete or template path against a route pattern (e.g. /orders/42 -> /orders/[id], /services/:p/:p -> /services/postgres/:id). */
export function routeMatchesPattern(candidate, pattern) {
  const c = String(candidate || '').split('?')[0].split('#')[0].trim();
  const p = String(pattern || '').trim();
  if (!c || !p) return false;
  if (c === p) return true;
  if (!c.startsWith('/') || !p.startsWith('/')) return c.toLowerCase() === p.toLowerCase();
  const cClean = c.length > 1 ? c.replace(/\/+$/, '') : '/';
  const pClean = p.length > 1 ? p.replace(/\/+$/, '') : '/';
  if (cClean === pClean) return true;
  const cSegs = cClean === '/' ? [] : cClean.slice(1).split('/');
  const pSegs = pClean === '/' ? [] : pClean.slice(1).split('/');
  let usedCandidateWildcard = false;
  let literalMatches = 0;
  for (let i = 0; i < pSegs.length; i++) {
    const ps = pSegs[i];
    if (/^\[\.\.\.[^/\]]+\]$/.test(ps) || ps === '*' || ps === ':path*') {
      return i <= cSegs.length;
    }
    if (i >= cSegs.length) return false;
    const cs = cSegs[i];
    if (isDynSegment(ps)) {
      if (!cs) return false;
      continue;
    }
    if (isDynSegment(cs)) {
      usedCandidateWildcard = true;
      continue;
    }
    if (cs !== ps) return false;
    literalMatches += 1;
  }
  if (cSegs.length !== pSegs.length) return false;
  if (usedCandidateWildcard && literalMatches === 0) return false;
  return true;
}

function middlewareMatchesRoute(matcher, routePattern) {
  const m = String(matcher || '').trim();
  const r = String(routePattern || '').trim();
  if (!m || !r || !r.startsWith('/')) return false;
  if (m === '/' && r === '/') return true;
  // Handle Next.js matcher `/admin/:path*`, `/orders/:id*`, `/admin/(.*)`
  const prefixMatch = m.match(/^(\/[^(:*]+?)\/?(?::[A-Za-z0-9_]+\*|\(\.\*\)|\*)$/);
  if (prefixMatch) {
    const pref = prefixMatch[1].replace(/\/+$/, '') || '/';
    return r === pref || r.startsWith(pref + '/');
  }
  // Ignore negative lookahead catch-alls unless specifically positive
  if (m.includes('(?!')) return false;
  return routeMatchesPattern(r, m);
}

function layoutCoversRoute(layoutScope, routePattern) {
  if (!layoutScope || !routePattern || !routePattern.startsWith('/')) return false;
  if (layoutScope === '/') return true;
  return routePattern === layoutScope || routePattern.startsWith(layoutScope + '/');
}

/** Builds a safe, honest static wireframe summary for unvisited pages from scanned uiElements. */
export function buildStaticSketch(uiList = []) {
  const list = Array.isArray(uiList) ? uiList : [];
  const items = [];
  for (const el of list.slice(0, 12)) {
    const tag = String(el.tag || '').toLowerCase();
    let kind = 'block';
    if (/^h[1-6]$/.test(tag)) kind = 'heading';
    else if (tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'textfield' || tag === 'textinput') kind = 'input';
    else if (tag === 'button' || tag === 'pressable' || tag === 'touchableopacity' || tag === 'elevatedbutton') kind = 'button';
    else if (tag === 'a' || tag === 'link') kind = 'link';
    else if (tag === 'form') kind = 'form';
    else if (tag === 'table') kind = 'table';
    items.push({
      kind,
      tag: el.tag || 'div',
      label: String(el.text || el.ariaLabel || el.placeholder || el.href || el.testId || el.tag || '').slice(0, 36),
      line: el.line || 1,
    });
  }
  return {
    basis: 'STATIC',
    count: list.length,
    items: items.slice(0, 8),
  };
}

function mergeAccessRecords(guards, projectHasAnyGuard) {
  if (!guards.length) {
    return {
      level: projectHasAnyGuard ? 'unknown' : 'public',
      roles: [],
      basis: 'STATIC',
      confidence: projectHasAnyGuard ? 'none' : 'none',
      loginTarget: null,
      evidence: [],
    };
  }
  // Separate real AST/heuristic guards from pure name-hints
  const strong = guards.filter((g) => g.confidence !== 'name-hint');
  const pool = strong.length ? strong : guards;

  let bestLevel = 'unknown';
  let bestConfidence = 'none';
  let loginTarget = null;
  const roles = new Set();
  const evidence = [];
  const seenEv = new Set();

  for (const g of pool) {
    if ((LEVEL_RANK[g.level] || 0) > (LEVEL_RANK[bestLevel] || 0)) bestLevel = g.level;
    if ((CONFIDENCE_RANK[g.confidence] || 0) > (CONFIDENCE_RANK[bestConfidence] || 0)) bestConfidence = g.confidence;
    if (!loginTarget && g.loginTarget) loginTarget = g.loginTarget;
    for (const r of g.roles || []) if (r) roles.add(r);
    const ek = `${g.file}|${g.line}|${g.kind}`;
    if (!seenEv.has(ek)) {
      seenEv.add(ek);
      evidence.push({ file: g.file, line: g.line || 1, kind: g.kind || g.level, confidence: g.confidence });
    }
  }

  return {
    level: bestLevel,
    roles: [...roles],
    basis: 'STATIC',
    confidence: bestConfidence,
    loginTarget,
    evidence,
  };
}

function tarjanScc(nodeIds, adj) {
  let index = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const stack = [];
  const sccs = [];

  function strongConnect(v) {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) || []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      sccs.push(comp);
    }
  }

  for (const id of nodeIds) {
    if (!indices.has(id)) strongConnect(id);
  }
  return sccs;
}

/**
 * Pure O(V+E) Page Flow builder, reachability/loop/conflict analyzer, and observation merger.
 */
export function buildPageFlow(
  graph,
  {
    navObservations = [],
    accessObservations = [],
    pageSnapshots = new Map(),
    persona = 'unlabeled',
    publicFiles = new Set(),
  } = {},
) {
  const nodes = graph?.nodes || [];
  const fileMeta = graph?.fileMeta || {};
  const uiElements = graph?.uiElements || {};

  // 1. Collect all page / screen nodes (deduplicate screens with same label+file)
  const pages = [];
  const pageById = new Map();
  const pagesByFile = new Map();
  const seenScreenKey = new Set();

  for (const n of nodes) {
    if (n.kind !== 'route' && n.kind !== 'screen') continue;
    const pattern = String(n.label || '').trim();
    if (!pattern) continue;
    const file = norm(n.path || '');
    if (n.kind === 'screen') {
      const sk = `${pattern}|${n.platform || ''}`;
      if (seenScreenKey.has(sk)) continue;
      seenScreenKey.add(sk);
    }
    const page = {
      id: n.id,
      pattern,
      kind: n.kind,
      platform: n.platform || (n.kind === 'route' ? 'web' : 'mobile'),
      file,
      line: n.line || 1,
      needsParam: pattern.includes('[') || pattern.includes(':') || pattern.includes('{'),
      access: null,
      visited: false,
      hasThumbnail: false,
      capturedAt: null,
      sketch: buildStaticSketch(uiElements[file] || []),
      observedAccess: [],
      issues: [],
      depth: -1,
      group: pattern.startsWith('/') ? (pattern.slice(1).split('/')[0] || 'root') : (n.platform || 'mobile'),
    };
    pages.push(page);
    pageById.set(page.id, page);
    if (file) {
      if (!pagesByFile.has(file)) pagesByFile.set(file, []);
      pagesByFile.get(file).push(page);
    }
  }

  const apiPatterns = nodes.filter((n) => n.kind === 'api').map((n) => String(n.label || ''));

  // 2. Collect middleware & layout guards and resolve project-wide guard existence
  const middlewareGuards = [];
  const layoutEntries = [];
  let projectHasAnyGuard = false;

  for (const [rel, meta] of Object.entries(fileMeta)) {
    const gRefs = meta?.guardRefs || [];
    if (gRefs.some((g) => g.confidence !== 'name-hint')) projectHasAnyGuard = true;
    if (meta?.isMiddleware) {
      middlewareGuards.push({
        file: rel,
        matchers: meta.middlewareMatchers || [],
        guards: gRefs,
      });
    }
    if (meta?.isLayout && meta?.layoutScope) {
      layoutEntries.push({
        file: rel,
        scope: meta.layoutScope,
        navRefs: meta.navRefs || [],
        guards: gRefs,
      });
    }
  }

  // 3. Build resolved file import adjacency (depth <= 6) so component links/guards attribute to owning pages
  const fileImportsAdj = new Map();
  for (const [rel, meta] of Object.entries(fileMeta)) {
    const resolved = Array.isArray(meta?.resolvedImports) ? meta.resolvedImports : [];
    fileImportsAdj.set(rel, resolved);
  }

  function collectTransitiveFiles(rootFile, maxDepth = 6) {
    const visited = new Set([rootFile]);
    const queue = [{ f: rootFile, d: 0 }];
    while (queue.length) {
      const { f, d } = queue.shift();
      if (d >= maxDepth) continue;
      for (const nxt of fileImportsAdj.get(f) || []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push({ f: nxt, d: d + 1 });
        }
      }
    }
    return visited;
  }

  function isGuardModule(rel) {
    if (GUARD_MODULE_PATH_RE.test(rel)) return true;
    const meta = fileMeta[rel] || {};
    return (meta.guardRefs || []).some((g) => /^<|^(?:require|assert)[A-Z]|^with[A-Z]/.test(g.kind || '')) ||
      (meta.navRefs || []).some((r) => r.via === 'redirect');
  }

  // Compute access per page (middleware + layout inheritance + page & imported component guards)
  const rolesSet = new Set();
  for (const page of pages) {
    const applicableGuards = [];
    for (const mw of middlewareGuards) {
      if (!mw.guards.length) continue;
      const applies = mw.matchers.length
        ? mw.matchers.some((m) => middlewareMatchesRoute(m, page.pattern))
        : false;
      if (applies) applicableGuards.push(...mw.guards);
    }
    for (const lay of layoutEntries) {
      if (lay.guards.length && layoutCoversRoute(lay.scope, page.pattern)) {
        applicableGuards.push(...lay.guards);
      }
    }
    if (page.file) {
      const closure = collectTransitiveFiles(page.file, 4);
      for (const cf of closure) {
        const gRefs = fileMeta[cf]?.guardRefs || [];
        if (cf === page.file) applicableGuards.push(...gRefs);
        // Imported modules only pass guards on when they wrap/guard the page, not when a shared helper reads `.role`.
        else if (isGuardModule(cf)) applicableGuards.push(...gRefs.filter((g) => g.confidence !== 'name-hint'));
      }
    }
    page.access = mergeAccessRecords(applicableGuards, projectHasAnyGuard);
    for (const r of page.access.roles) rolesSet.add(r);
  }

  // 4. Target matching helper
  function findMatchingPage(target) {
    if (!target) return null;
    // Exact match first
    let found = pages.find((p) => p.pattern === target);
    if (found) return found;
    // Dynamic pattern match
    found = pages.find((p) => routeMatchesPattern(target, p.pattern));
    if (found) return found;
    // Screen name match (e.g. 'OrdersScreen' or 'Orders')
    const lower = target.toLowerCase();
    found = pages.find((p) => p.kind === 'screen' && p.pattern.toLowerCase() === lower);
    return found || null;
  }

  function isKnownNonPageTarget(target) {
    if (!target) return false;
    if (apiPatterns.some((ap) => routeMatchesPattern(target, ap))) return true;
    if (target.startsWith('/api/')) return true;
    const cleanPub = target.replace(/^\/+/, '');
    if (publicFiles && publicFiles.has(cleanPub)) return true;
    if (/\.(?:png|jpe?g|gif|svg|webp|ico|pdf|txt|xml|json|css|js|mp4|woff2?)$/i.test(target)) return true;
    return false;
  }

  // 5. Assemble shared layout hubs + page->page edges + broken/external targets
  const hubs = [];
  const edgeMap = new Map();
  const brokenTargets = new Map();
  const externalTargets = new Map();
  let unresolvedDynamicNav = 0;

  function upsertEdge({ source, target, via, basis, confidence, evidence, observed }) {
    if (!source || !target) return;
    const key = `${source}|${target}|${via}`;
    const prev = edgeMap.get(key);
    if (prev) {
      if (prev.basis !== basis) prev.basis = 'both';
      if (evidence) {
        const ek = `${evidence.file}|${evidence.line}`;
        if (!prev.evidence.some((x) => `${x.file}|${x.line}` === ek)) prev.evidence.push(evidence);
      }
      if (observed) {
        prev.observed = {
          count: (prev.observed?.count || 0) + (observed.count || 1),
          lastTs: Math.max(prev.observed?.lastTs || 0, observed.lastTs || 0),
          causes: [...new Set([...(prev.observed?.causes || []), ...(observed.causes || [])])],
        };
      }
      return;
    }
    edgeMap.set(key, {
      id: 'flow-edge:' + hash(key),
      source,
      target,
      via,
      basis,
      confidence: confidence || 'exact',
      evidence: evidence ? [evidence] : [],
      observed: observed || null,
    });
  }

  function registerNavRef(sourceId, ref) {
    if (ref.confidence === 'dynamic' || !ref.target) {
      unresolvedDynamicNav += 1;
      return;
    }
    if (ref.isExternal) {
      const extId = 'external:' + hash(ref.target);
      if (!externalTargets.has(extId)) {
        externalTargets.set(extId, { id: extId, pattern: ref.target, kind: 'external' });
      }
      upsertEdge({
        source: sourceId,
        target: extId,
        via: ref.via,
        basis: 'static',
        confidence: 'exact',
        evidence: { file: ref.file, line: ref.line },
      });
      return;
    }
    const targetPage = findMatchingPage(ref.target);
    if (targetPage) {
      upsertEdge({
        source: sourceId,
        target: targetPage.id,
        via: ref.via,
        basis: 'static',
        confidence: ref.confidence,
        evidence: { file: ref.file, line: ref.line },
      });
      return;
    }
    if (isKnownNonPageTarget(ref.target)) return;
    // Non-slash relative paths, dynamic-only templates (e.g. `/:p`), or unmatched mobile widget classes are not provable 404s.
    if (ref.isClassTarget || !ref.target.startsWith('/') || /^\/(?::p\/?)+$/.test(ref.target)) {
      unresolvedDynamicNav += 1;
      return;
    }
    // Config-array entries (e.g. `{ href: '/sales', children: [...] }`) are menu group prefixes when child pages exist.
    if (ref.fromConfig && pages.some((p) => p.pattern.startsWith(`${ref.target}/`))) return;

    // Broken internal navigation target
    const bId = 'broken:' + hash(ref.target);
    if (!brokenTargets.has(bId)) {
      brokenTargets.set(bId, {
        id: bId,
        pattern: ref.target,
        kind: 'broken',
        evidence: [],
      });
    }
    const bt = brokenTargets.get(bId);
    bt.evidence.push({ file: ref.file, line: ref.line });
    upsertEdge({
      source: sourceId,
      target: bId,
      via: ref.via,
      basis: 'static',
      confidence: ref.confidence,
      evidence: { file: ref.file, line: ref.line },
    });
  }

  // Layout hubs (collapse layout nav links into 1 hub per layout instead of N*M edges;
  // layout redirects attach to covered pages so guard redirect loops are caught accurately).
  const layoutFiles = new Set(layoutEntries.map((l) => l.file));
  for (const lay of layoutEntries) {
    const closure = collectTransitiveFiles(lay.file, 5);
    const navs = [];
    for (const cf of closure) {
      navs.push(...(fileMeta[cf]?.navRefs || []));
    }
    const coveredPageIds = pages.filter((p) => layoutCoversRoute(lay.scope, p.pattern)).map((p) => p.id);
    const hubNavs = navs.filter((r) => r.via !== 'redirect' && r.target);
    const redirNavs = navs.filter((r) => r.via === 'redirect');
    if (hubNavs.length) {
      const hubId = 'hub:' + hash(lay.file);
      hubs.push({
        id: hubId,
        label: `Layout Nav (${lay.scope})`,
        scope: lay.scope,
        file: lay.file,
        coveredPageIds,
        linkCount: hubNavs.length,
      });
      for (const ref of hubNavs) registerNavRef(hubId, ref);
    }
    for (const ref of redirNavs) {
      for (const pid of coveredPageIds) registerNavRef(pid, ref);
    }
  }

  // Page-owned navigation refs (page file + imported components, excluding layouts)
  for (const page of pages) {
    if (!page.file) continue;
    const closure = collectTransitiveFiles(page.file, 6);
    for (const cf of closure) {
      if (layoutFiles.has(cf)) continue;
      for (const ref of fileMeta[cf]?.navRefs || []) {
        if (ref.sourceOverride) continue;
        registerNavRef(page.id, ref);
      }
    }
  }

  // Config-level redirects (e.g. next.config.js redirects())
  for (const meta of Object.values(fileMeta)) {
    for (const ref of meta?.navRefs || []) {
      if (!ref.sourceOverride) continue;
      const srcPage = findMatchingPage(ref.sourceOverride);
      if (srcPage) registerNavRef(srcPage.id, ref);
    }
  }

  // 6. Merge runtime navigation observations
  for (const obs of navObservations || []) {
    const fromPage = findMatchingPage(obs.from);
    const toPage = findMatchingPage(obs.to);
    if (toPage) toPage.visited = true;
    if (fromPage) fromPage.visited = true;
    if (fromPage && toPage && fromPage.id !== toPage.id) {
      upsertEdge({
        source: fromPage.id,
        target: toPage.id,
        via: obs.cause === 'replace' ? 'replace' : 'push',
        basis: 'observed',
        confidence: 'observed',
        evidence: null,
        observed: { count: obs.count || 1, lastTs: obs.lastTs || Date.now(), causes: obs.causes || [obs.cause || 'push'] },
      });
    }
  }

  // 7. Merge runtime access observations & page thumbnails
  const observedLoopRoutes = new Set();
  const byRouteAccess = new Map();
  for (const acc of accessObservations || []) {
    const targetPage = findMatchingPage(acc.route);
    if (!targetPage) continue;
    if (!byRouteAccess.has(targetPage.id)) byRouteAccess.set(targetPage.id, []);
    byRouteAccess.get(targetPage.id).push(acc);
    if (acc.status >= 200 && acc.status < 400) targetPage.visited = true;
    if (acc.redirectLoop) observedLoopRoutes.add(targetPage.id);
  }
  for (const page of pages) {
    const list = (byRouteAccess.get(page.id) || []).slice(-20);
    page.observedAccess = list;
    const snap = pageSnapshots instanceof Map
      ? (pageSnapshots.get(page.id) || pageSnapshots.get(page.pattern))
      : null;
    if (snap && snap.html) {
      page.hasThumbnail = true;
      page.capturedAt = snap.capturedAt || null;
      page.visited = true;
    }
  }

  // 8. Identify entry points
  const entries = [];
  const webRoot = pages.find((p) => p.kind === 'route' && p.pattern === '/');
  if (webRoot) entries.push(webRoot.id);
  for (const platform of ['expo', 'react-native', 'flutter', 'android', 'ios']) {
    const pPages = pages.filter((p) => p.platform === platform);
    if (!pPages.length) continue;
    const preferred =
      pPages.find((p) => p.pattern === '/' || /^index$/i.test(p.pattern) || /MainActivity|Home|Root/i.test(p.pattern)) ||
      pPages[0];
    if (preferred && !entries.includes(preferred.id)) entries.push(preferred.id);
  }
  if (!entries.length && pages.length) entries.push(pages[0].id);

  // 9. Graph analysis (O(V+E)): BFS reachability, orphans, dead-ends, broken targets, Tarjan SCC redirect loops, auth conflicts
  const edges = [...edgeMap.values()];
  const outAdj = new Map();
  const inDegree = new Map();
  const nonHubOutCount = new Map();
  for (const p of pages) {
    outAdj.set(p.id, []);
    inDegree.set(p.id, 0);
    nonHubOutCount.set(p.id, 0);
  }
  for (const h of hubs) outAdj.set(h.id, []);

  for (const e of edges) {
    if (!outAdj.has(e.source)) outAdj.set(e.source, []);
    outAdj.get(e.source).push(e.target);
    if (inDegree.has(e.target)) inDegree.set(e.target, inDegree.get(e.target) + 1);
    if (nonHubOutCount.has(e.source) && pageById.has(e.target) && e.source !== e.target) {
      nonHubOutCount.set(e.source, nonHubOutCount.get(e.source) + 1);
    }
  }

  // BFS from entry roots (also traverse layout hub covering any reached page)
  const reachable = new Set(entries);
  const depthMap = new Map(entries.map((id) => [id, 0]));
  const queue = [...entries];
  const expandedHubs = new Set();

  while (queue.length) {
    const cur = queue.shift();
    const curDepth = depthMap.get(cur) || 0;
    // Expand any layout hub covering cur
    for (const h of hubs) {
      if (!expandedHubs.has(h.id) && h.coveredPageIds.includes(cur)) {
        expandedHubs.add(h.id);
        for (const nxt of outAdj.get(h.id) || []) {
          if (pageById.has(nxt) && !reachable.has(nxt)) {
            reachable.add(nxt);
            depthMap.set(nxt, curDepth + 1);
            queue.push(nxt);
          }
        }
      }
    }
    for (const nxt of outAdj.get(cur) || []) {
      if (pageById.has(nxt) && !reachable.has(nxt)) {
        reachable.add(nxt);
        depthMap.set(nxt, curDepth + 1);
        queue.push(nxt);
      }
    }
  }

  for (const p of pages) {
    p.depth = depthMap.has(p.id) ? depthMap.get(p.id) : -1;
  }

  const findings = [];
  const dynamicCaveat = unresolvedDynamicNav > 0
    ? `Unresolved dynamic navigations (${unresolvedDynamicNav}) exist; static candidate is not definitive.`
    : null;

  for (const p of pages) {
    const isEntry = entries.includes(p.id);
    if (!isEntry && (inDegree.get(p.id) || 0) === 0) {
      p.issues.push('orphan');
      findings.push({
        id: 'finding:' + hash(`orphan:${p.id}`),
        kind: 'orphan',
        severity: 'warning',
        basis: 'STATIC',
        pageIds: [p.id],
        evidence: p.file ? [{ file: p.file, line: p.line }] : [],
        caveat: dynamicCaveat,
      });
    }
    if (!reachable.has(p.id)) {
      p.issues.push('unreachable');
      findings.push({
        id: 'finding:' + hash(`unreachable:${p.id}`),
        kind: 'unreachable',
        severity: 'warning',
        basis: 'STATIC',
        pageIds: [p.id],
        evidence: p.file ? [{ file: p.file, line: p.line }] : [],
        caveat: dynamicCaveat,
      });
    }
    if ((nonHubOutCount.get(p.id) || 0) === 0) {
      const coveredByHub = hubs.some((h) => h.coveredPageIds.includes(p.id));
      p.issues.push('dead-end');
      findings.push({
        id: 'finding:' + hash(`dead-end:${p.id}`),
        kind: coveredByHub ? 'dead-end-shared-nav-only' : 'dead-end',
        severity: 'info',
        basis: 'STATIC',
        pageIds: [p.id],
        evidence: p.file ? [{ file: p.file, line: p.line }] : [],
        caveat: null,
      });
    }
  }

  // Broken link findings
  for (const bt of brokenTargets.values()) {
    const srcIds = edges.filter((e) => e.target === bt.id).map((e) => e.source);
    findings.push({
      id: 'finding:' + hash(`broken:${bt.pattern}`),
      kind: 'broken-target',
      severity: 'warning',
      basis: 'STATIC',
      target: bt.pattern,
      pageIds: [...new Set(srcIds)],
      evidence: bt.evidence,
      caveat: graph?.coverage?.truncated ? 'Project scan was truncated; verify whether this route file was skipped.' : null,
    });
  }

  // Redirect loops (Tarjan SCC on redirect edges + guard loginTarget redirects)
  const redirAdj = new Map();
  for (const p of pages) redirAdj.set(p.id, new Set());
  for (const e of edges) {
    if (e.via === 'redirect' && pageById.has(e.source) && pageById.has(e.target)) {
      redirAdj.get(e.source).add(e.target);
    }
  }
  const sccs = tarjanScc(pages.map((p) => p.id), redirAdj);
  for (const comp of sccs) {
    const isSelfLoop = comp.length === 1 && redirAdj.get(comp[0])?.has(comp[0]);
    if (comp.length >= 2 || isSelfLoop) {
      for (const pid of comp) {
        const p = pageById.get(pid);
        if (p && !p.issues.includes('redirect-loop')) p.issues.push('redirect-loop');
      }
      findings.push({
        id: 'finding:' + hash(`loop:${comp.slice().sort().join(',')}`),
        kind: 'redirect-loop',
        severity: 'error',
        basis: 'STATIC',
        pageIds: comp,
        evidence: comp.map((pid) => ({ file: pageById.get(pid)?.file || '', line: pageById.get(pid)?.line || 1 })),
        caveat: null,
      });
    }
  }
  for (const pid of observedLoopRoutes) {
    const p = pageById.get(pid);
    if (p && !p.issues.includes('redirect-loop')) p.issues.push('redirect-loop');
    findings.push({
      id: 'finding:' + hash(`obs-loop:${pid}`),
      kind: 'observed-redirect-loop',
      severity: 'error',
      basis: 'OBSERVED',
      pageIds: [pid],
      evidence: p?.file ? [{ file: p.file, line: p.line }] : [],
      caveat: null,
    });
  }

  // Auth boundary links & Auth conflicts (STATIC vs labeled OBSERVED)
  for (const e of edges) {
    const src = pageById.get(e.source);
    const dst = pageById.get(e.target);
    if (src && dst && (LEVEL_RANK[dst.access.level] || 0) > (LEVEL_RANK[src.access.level] || 0)) {
      e.authBoundary = true;
    }
  }

  for (const p of pages) {
    if (p.access.confidence === 'name-hint' || p.access.level === 'public' || p.access.level === 'unknown') continue;
    for (const acc of p.observedAccess) {
      if (!acc.persona || acc.persona === 'unlabeled') continue;
      if (acc.status >= 200 && acc.status < 300) {
        const shouldBlock =
          (p.access.level === 'auth' && acc.persona === 'anon') ||
          (p.access.level === 'role' &&
            (acc.persona === 'anon' ||
              acc.persona === 'user' ||
              (acc.persona.startsWith('role:') && !p.access.roles.includes(acc.persona.slice(5)))));
        if (shouldBlock) {
          if (!p.issues.includes('auth-conflict')) p.issues.push('auth-conflict');
          findings.push({
            id: 'finding:' + hash(`conflict:${p.id}:${acc.persona}`),
            kind: 'auth-conflict',
            severity: 'error',
            basis: 'OBSERVED',
            pageIds: [p.id],
            persona: acc.persona,
            observedStatus: acc.status,
            staticAccess: p.access.level === 'role' ? `role:${p.access.roles.join(',')}` : p.access.level,
            evidence: p.access.evidence,
            caveat: 'Possible missing runtime guard or static guard over-inference.',
          });
          break;
        }
      }
    }
  }

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    pages,
    edges,
    hubs,
    brokenTargets: [...brokenTargets.values()],
    externalTargets: [...externalTargets.values()],
    findings,
    roles: [...rolesSet].sort(),
    entries,
    persona,
    coverage: {
      unresolvedDynamicNav,
      pageCount: pages.length,
      edgeCount: edges.length,
      limitations: [
        'Static link and guard inference cannot evaluate arbitrary runtime expressions or database-backed RBAC rules.',
        'Orphan, unreachable, dead-end, and broken-target items are STATIC candidates.',
        'Name-hint guards are informational and do not classify a page as blocked.',
      ],
    },
  };
}

/**
 * Evaluates a persona lens ('all' | 'anon' | 'user' | 'role:<name>') across all pages.
 * Does not assume any hierarchy between distinct roles.
 */
export function evaluatePersonaLens(flow, lens = 'all') {
  const result = {};
  const pages = flow?.pages || [];
  if (!lens || lens === 'all') {
    for (const p of pages) {
      result[p.id] = p.issues.includes('unreachable') ? 'unreachable' : p.access?.level === 'unknown' ? 'unknown' : 'accessible';
    }
    return result;
  }

  const passesGuard = (p) => {
    const lv = p.access?.level || 'unknown';
    const conf = p.access?.confidence || 'none';
    if (lv === 'unknown') return 'unknown';
    if (conf === 'name-hint') return 'accessible';
    if (lv === 'public') return true;
    if (lv === 'auth') return lens !== 'anon';
    if (lv === 'role') {
      if (!lens.startsWith('role:')) return false;
      return (p.access.roles || []).includes(lens.slice(5));
    }
    return true;
  };

  const passMap = new Map();
  for (const p of pages) passMap.set(p.id, passesGuard(p));

  // BFS over pages that pass the guard for this persona
  const outAdj = new Map();
  for (const e of flow.edges || []) {
    if (!outAdj.has(e.source)) outAdj.set(e.source, []);
    outAdj.get(e.source).push(e.target);
  }
  const hubs = flow.hubs || [];
  const start = (flow.entries || []).filter((id) => passMap.get(id) !== false);
  const reached = new Set(start);
  const queue = [...start];
  const expandedHubs = new Set();

  while (queue.length) {
    const cur = queue.shift();
    for (const h of hubs) {
      if (!expandedHubs.has(h.id) && h.coveredPageIds.includes(cur)) {
        expandedHubs.add(h.id);
        for (const nxt of outAdj.get(h.id) || []) {
          if (passMap.has(nxt) && passMap.get(nxt) !== false && !reached.has(nxt)) {
            reached.add(nxt);
            queue.push(nxt);
          }
        }
      }
    }
    for (const nxt of outAdj.get(cur) || []) {
      if (passMap.has(nxt) && passMap.get(nxt) !== false && !reached.has(nxt)) {
        reached.add(nxt);
        queue.push(nxt);
      }
    }
  }

  for (const p of pages) {
    const g = passMap.get(p.id);
    if (g === false) result[p.id] = 'blocked';
    else if (g === 'unknown') result[p.id] = 'unknown';
    else if (!reached.has(p.id)) result[p.id] = 'unreachable';
    else result[p.id] = 'accessible';
  }
  return result;
}

/** Finds shortest navigation path between two pages (respecting optional persona lens). */
export function findShortestPagePath(flow, fromId, toId, lens = 'all') {
  if (!fromId || !toId) return null;
  if (fromId === toId) return [fromId];
  const lensMap = evaluatePersonaLens(flow, lens);
  const outAdj = new Map();
  for (const e of flow?.edges || []) {
    if (!outAdj.has(e.source)) outAdj.set(e.source, []);
    outAdj.get(e.source).push(e.target);
  }
  const visited = new Set([fromId]);
  const parent = new Map();
  const queue = [fromId];
  while (queue.length) {
    const cur = queue.shift();
    for (const nxt of outAdj.get(cur) || []) {
      if (visited.has(nxt)) continue;
      if (lens !== 'all' && lensMap[nxt] === 'blocked') continue;
      visited.add(nxt);
      parent.set(nxt, cur);
      if (nxt === toId) {
        const path = [toId];
        let p = cur;
        while (p) {
          path.push(p);
          p = parent.get(p);
        }
        return path.reverse();
      }
      queue.push(nxt);
    }
  }
  return null;
}
