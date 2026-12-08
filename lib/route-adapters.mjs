import fs from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import { expoRouterPattern, extractReactNavigationScreens } from './mobile-scanner.mjs';

const EXPRESS_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all']);
const MAX_MANIFEST_BYTES = 512 * 1024;

function getStringLiteralValue(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

function hasDirective(statements, directive) {
  if (!Array.isArray(statements) || !statements.length) return false;
  for (const st of statements) {
    if (!ts.isExpressionStatement(st)) break;
    const val = getStringLiteralValue(st.expression);
    if (val === null) break;
    if (val === directive) return true;
  }
  return false;
}

export function hasUseServerDirective(sf) {
  return hasDirective(sf?.statements, 'use server');
}

export function hasUseClientDirective(sf) {
  return hasDirective(sf?.statements, 'use client');
}

export function hasInlineUseServer(fnNode) {
  if (!fnNode?.body || !ts.isBlock(fnNode.body)) return false;
  return hasDirective(fnNode.body.statements, 'use server');
}

function joinRoutePaths(prefix, sub) {
  const a = String(prefix || '').replace(/\/+$/, '');
  const b = String(sub || '').replace(/^\/+/, '');
  const combined = '/' + [a.replace(/^\/+/, ''), b].filter(Boolean).join('/');
  return combined.replace(/\/+/g, '/') || '/';
}

function unwrapExpr(node) {
  let cur = node;
  while (cur && (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur))) {
    cur = cur.expression;
  }
  return cur;
}

function getPropertyByName(objLit, name) {
  if (!objLit || !ts.isObjectLiteralExpression(objLit)) return null;
  for (const prop of objLit.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const k = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
      if (k === name) return prop.initializer;
    } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === name) {
      return prop.name;
    } else if (ts.isMethodDeclaration(prop) && ts.isIdentifier(prop.name) && prop.name.text === name) {
      return prop;
    }
  }
  return null;
}

function extractDynamicImportSpec(node) {
  let found = null;
  const walk = (n) => {
    if (found || !n) return;
    if (
      ts.isCallExpression(n) &&
      n.expression.kind === ts.SyntaxKind.ImportKeyword &&
      n.arguments[0] &&
      (ts.isStringLiteral(n.arguments[0]) || ts.isNoSubstitutionTemplateLiteral(n.arguments[0]))
    ) {
      found = n.arguments[0].text;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return found;
}

function extractJsxTagIdent(node) {
  let found = null;
  const walk = (n) => {
    if (found || !n) return;
    if (ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) {
      const tag = n.tagName;
      if (ts.isIdentifier(tag) && /^[A-Z]/.test(tag.text) && !/^(?:Outlet|Navigate|Redirect|Suspense|Fragment|ErrorBoundary|RouteErrorBoundary)$/.test(tag.text)) {
        found = tag.text;
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return found;
}

/**
 * Extracts Next.js Server Actions, React Router v6/v7 / Remix routes, Vue Router routes,
 * TanStack Router routes, and Express / Fastify / Hono HTTP routes from a TypeScript SourceFile.
 */
export function extractFrameworkMetadataForFile(sf, relPath, { hashFn, lineOf, mobile = null, resolveImport = null }) {
  const normalizedRel = String(relPath || '').replace(/\\/g, '/');
  const isUseServerModule = hasUseServerDirective(sf);
  const isUseClientModule = hasUseClientDirective(sf);

  const serverActions = [];
  const actionInvocations = [];
  const extraRoutes = [];
  const extraApiRoutes = [];
  const routerMounts = [];
  const screens = [];

  // Collect local imports, string constants, and route config variables for Vue Router / React Router resolution.
  const localImports = new Map();
  const localStringConsts = new Map();
  const localRouteVars = new Map();
  let importsVueRouter = false;
  let importsReactRouter = false;
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
      const spec = st.moduleSpecifier.text;
      if (spec === 'vue-router') importsVueRouter = true;
      if (spec === 'react-router' || spec === 'react-router-dom') importsReactRouter = true;
      if (st.importClause) {
        if (st.importClause.name) localImports.set(st.importClause.name.text, spec);
        const nb = st.importClause.namedBindings;
        if (nb && ts.isNamedImports(nb)) {
          for (const el of nb.elements) localImports.set(el.name.text, spec);
        }
      }
    } else if (ts.isVariableStatement(st)) {
      for (const decl of st.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          const init = unwrapExpr(decl.initializer);
          const sVal = getStringLiteralValue(init);
          if (sVal !== null) localStringConsts.set(decl.name.text, sVal);
          else if (ts.isArrayLiteralExpression(init) || ts.isObjectLiteralExpression(init)) {
            localRouteVars.set(decl.name.text, init);
          }
        }
      }
    }
  }

  const resolveStringLike = (expr) => {
    const u = unwrapExpr(expr);
    if (!u) return null;
    const direct = getStringLiteralValue(u);
    if (direct !== null) return direct;
    if (ts.isIdentifier(u) && localStringConsts.has(u.text)) return localStringConsts.get(u.text);
    return null;
  };

  const resolveRouteTargetFile = (objLit) => {
    if (!resolveImport) return normalizedRel;
    for (const key of ['component', 'Component', 'element', 'lazy']) {
      const val = unwrapExpr(getPropertyByName(objLit, key));
      if (!val) continue;
      if (ts.isIdentifier(val) && localImports.has(val.text)) {
        const hit = resolveImport(localImports.get(val.text));
        if (hit) return hit;
      }
      const dynSpec = extractDynamicImportSpec(val);
      if (dynSpec) {
        const hit = resolveImport(dynSpec);
        if (hit) return hit;
      }
      const jsxIdent = extractJsxTagIdent(val);
      if (jsxIdent && localImports.has(jsxIdent)) {
        const hit = resolveImport(localImports.get(jsxIdent));
        if (hit) return hit;
      }
    }
    return normalizedRel;
  };

  const seenConfigRoutes = new Set();
  const walkObjectRoutes = (node, currentPrefix, framework, visitedVars = new Set()) => {
    const cur = unwrapExpr(node);
    if (!cur) return;
    if (ts.isIdentifier(cur)) {
      if (visitedVars.has(cur.text) || !localRouteVars.has(cur.text)) return;
      const nextVisited = new Set(visitedVars);
      nextVisited.add(cur.text);
      walkObjectRoutes(localRouteVars.get(cur.text), currentPrefix, framework, nextVisited);
      return;
    }
    if (ts.isArrayLiteralExpression(cur)) {
      for (const el of cur.elements) {
        if (ts.isSpreadElement(el)) walkObjectRoutes(el.expression, currentPrefix, framework, visitedVars);
        else walkObjectRoutes(el, currentPrefix, framework, visitedVars);
      }
      return;
    }
    if (!ts.isObjectLiteralExpression(cur)) return;

    const pathExpr = getPropertyByName(cur, 'path');
    const indexExpr = getPropertyByName(cur, 'index');
    const childrenExpr = getPropertyByName(cur, 'children');
    const hasComponent = Boolean(
      getPropertyByName(cur, 'component') ||
      getPropertyByName(cur, 'Component') ||
      getPropertyByName(cur, 'element') ||
      getPropertyByName(cur, 'lazy'),
    );
    const isIndex = Boolean(indexExpr && indexExpr.kind === ts.SyntaxKind.TrueKeyword);
    const rawPath = pathExpr ? resolveStringLike(pathExpr) : null;

    let nextPrefix = currentPrefix;
    if (rawPath !== null) {
      const cleanedRaw = rawPath.trim();
      if (cleanedRaw === '' || cleanedRaw === '/') {
        nextPrefix = cleanedRaw === '/' ? '/' : (currentPrefix || '/');
      } else if (cleanedRaw.startsWith('/')) {
        nextPrefix = cleanedRaw.replace(/\/+$/, '') || '/';
      } else {
        nextPrefix = joinRoutePaths(currentPrefix, cleanedRaw);
      }
    } else if (isIndex) {
      nextPrefix = currentPrefix || '/';
    }

    const beforeCount = extraRoutes.length;
    if (childrenExpr) {
      walkObjectRoutes(childrenExpr, nextPrefix, framework, visitedVars);
    }
    const addedChildAtSameRoute = extraRoutes.slice(beforeCount).some((r) => r.route === nextPrefix);

    const isWildcardOnly = nextPrefix === '/*' || nextPrefix === '*' || /^\/:\w+\(\.\*\)\*?$/.test(nextPrefix);
    const shouldEmit =
      !isWildcardOnly &&
      !addedChildAtSameRoute &&
      (rawPath !== null || isIndex) &&
      (!childrenExpr || hasComponent);

    if (shouldEmit) {
      const routeLabel = nextPrefix.startsWith('/') ? nextPrefix : '/' + nextPrefix;
      const key = `${framework}|${routeLabel}`;
      if (!seenConfigRoutes.has(key)) {
        seenConfigRoutes.add(key);
        extraRoutes.push({
          framework,
          route: routeLabel,
          path: resolveRouteTargetFile(cur),
          line: lineOf(sf, cur),
        });
      }
    }
  };

  if (mobile?.detected) {
    const isExpoRouter = (mobile.stacks || []).some((s) => s.id === 'expo' && s.router === 'expo-router');
    if (isExpoRouter) {
      const expoRoute = expoRouterPattern(normalizedRel);
      if (expoRoute !== null) {
        extraRoutes.push({
          framework: 'expo-router',
          route: expoRoute,
          path: normalizedRel,
          line: 1,
        });
      }
    }
    const isRn = (mobile.stacks || []).some((s) => s.id === 'expo' || s.id === 'react-native');
    if (isRn) {
      screens.push(...extractReactNavigationScreens(sf, normalizedRel, { lineOf }));
    }
  }

  // 1. React Router / Remix file-based route convention: app/routes/*.tsx
  const cleanNoSrc = normalizedRel.replace(/^src\//, '');
  if (/^app\/routes\/.+\.[jt]sx?$/.test(cleanNoSrc)) {
    const stem = cleanNoSrc.slice('app/routes/'.length).replace(/\.[jt]sx?$/, '');
    const segs = stem
      .split(/[./]/)
      .filter(Boolean)
      .filter((s) => s !== '_index' && s !== 'index' && !s.startsWith('_'))
      .map((s) => (s.startsWith('$') ? `:${s.slice(1)}` : s));
    extraRoutes.push({
      framework: 'react-router-file',
      route: '/' + segs.join('/'),
      path: normalizedRel,
      line: 1,
    });
  }

  // 2. React Router v7 app/routes.ts config AST: route('/x', 'file'), index('file'), prefix('/admin', [...])
  if (/^(?:src\/)?app\/routes\.[jt]sx?$/.test(normalizedRel)) {
    const walkRouteConfig = (node, currentPrefix = '') => {
      if (ts.isCallExpression(node)) {
        const callee = ts.isIdentifier(node.expression)
          ? node.expression.text
          : ts.isPropertyAccessExpression(node.expression)
            ? node.expression.name.text
            : '';
        if (callee === 'prefix' && node.arguments.length >= 2) {
          const pref = getStringLiteralValue(node.arguments[0]) || '';
          walkRouteConfig(node.arguments[1], joinRoutePaths(currentPrefix, pref));
          return;
        }
        if (callee === 'route' && node.arguments.length >= 2) {
          const rPath = getStringLiteralValue(node.arguments[0]);
          const targetFile = getStringLiteralValue(node.arguments[1]);
          if (rPath !== null) {
            extraRoutes.push({
              framework: 'react-router-config',
              route: joinRoutePaths(currentPrefix, rPath),
              path: targetFile ? `app/${targetFile.replace(/^\.?\//, '').replace(/^app\//, '')}` : normalizedRel,
              line: lineOf(sf, node),
            });
          }
          if (node.arguments[2]) {
            walkRouteConfig(node.arguments[2], joinRoutePaths(currentPrefix, rPath || ''));
          }
          return;
        }
        if (callee === 'index' && node.arguments.length >= 1) {
          const targetFile = getStringLiteralValue(node.arguments[0]);
          extraRoutes.push({
            framework: 'react-router-config',
            route: currentPrefix || '/',
            path: targetFile ? `app/${targetFile.replace(/^\.?\//, '').replace(/^app\//, '')}` : normalizedRel,
            line: lineOf(sf, node),
          });
          return;
        }
      }
      ts.forEachChild(node, (child) => walkRouteConfig(child, currentPrefix));
    };
    walkRouteConfig(sf, '');
  }

  // Track local server-action function names & Express/Hono router variable declarations
  const visit = (node) => {
    // 3. Server Actions: module-level 'use server' exports OR inline 'use server' functions
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
      const isExport = Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
      const isAsync = Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
      if ((isUseServerModule && isExport && isAsync) || hasInlineUseServer(node)) {
        serverActions.push({
          id: 'server-action:' + hashFn(`${normalizedRel}:${node.name.text}:${node.getStart(sf)}`),
          name: node.name.text,
          path: normalizedRel,
          line: lineOf(sf, node),
          endLine: sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1,
          inline: !isUseServerModule,
        });
      }
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
      const varStmt = node.parent?.parent;
      const mods = varStmt && ts.canHaveModifiers(varStmt) ? ts.getModifiers(varStmt) : undefined;
      const isExport = Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
      const fnMods = ts.canHaveModifiers(node.initializer) ? ts.getModifiers(node.initializer) : undefined;
      const isAsync = Boolean(fnMods?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
      if ((isUseServerModule && isExport && isAsync) || hasInlineUseServer(node.initializer)) {
        serverActions.push({
          id: 'server-action:' + hashFn(`${normalizedRel}:${node.name.text}:${node.initializer.getStart(sf)}`),
          name: node.name.text,
          path: normalizedRel,
          line: lineOf(sf, node.initializer),
          endLine: sf.getLineAndCharacterOfPosition(node.initializer.getEnd()).line + 1,
          inline: !isUseServerModule,
        });
      }
    }

    // 4. Server Action invocations: <form action={fn}>, <button formAction={fn}>, useActionState(fn, ...)
    if (ts.isJsxAttribute(node) && ts.isIdentifier(node.name)) {
      const attrName = node.name.text;
      if ((attrName === 'action' || attrName === 'formAction') && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression) {
        const expr = node.initializer.expression;
        if (ts.isIdentifier(expr)) {
          actionInvocations.push({ actionName: expr.text, attr: attrName, file: normalizedRel, line: lineOf(sf, node) });
        }
      }
    }
    if (ts.isCallExpression(node)) {
      const callee = ts.isIdentifier(node.expression)
        ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression)
          ? node.expression.name.text
          : '';
      if ((callee === 'useActionState' || callee === 'useFormState') && node.arguments[0] && ts.isIdentifier(node.arguments[0])) {
        actionInvocations.push({ actionName: node.arguments[0].text, attr: callee, file: normalizedRel, line: lineOf(sf, node) });
      }

      // 5. TanStack Router: createFileRoute('/orders/$id')
      if (callee === 'createFileRoute' && node.arguments[0]) {
        const routeStr = getStringLiteralValue(node.arguments[0]);
        if (routeStr) {
          extraRoutes.push({
            framework: 'tanstack-router',
            route: routeStr.replace(/\$([A-Za-z0-9_]+)/g, ':$1'),
            path: normalizedRel,
            line: lineOf(sf, node),
          });
        }
      }

      // 5b. React Router v6/v7: createBrowserRouter / createHashRouter / createMemoryRouter / useRoutes
      if (
        (callee === 'createBrowserRouter' || callee === 'createHashRouter' || callee === 'createMemoryRouter' || (importsReactRouter && callee === 'useRoutes')) &&
        node.arguments[0]
      ) {
        walkObjectRoutes(node.arguments[0], '', 'react-router');
      }

      // 5c. Vue Router: createRouter({ routes })
      if (callee === 'createRouter' && node.arguments[0]) {
        const cfgObj = unwrapExpr(node.arguments[0]);
        const routesProp = cfgObj && ts.isObjectLiteralExpression(cfgObj) ? getPropertyByName(cfgObj, 'routes') : null;
        if (routesProp && (importsVueRouter || ts.isArrayLiteralExpression(unwrapExpr(routesProp)) || (ts.isIdentifier(routesProp) && localRouteVars.has(routesProp.text)))) {
          walkObjectRoutes(routesProp, '', 'vue-router');
        }
      }

      // 6. Express / Fastify / Hono: app|router|fastify.(get|post|put|patch|delete)('/path', handler)
      //    and 1-level prefix mount: app.use('/api', router) / app.route('/api', subApp)
      if (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression)) {
        const recv = node.expression.expression.text;
        const prop = node.expression.name.text.toLowerCase();
        if (/^(?:app|router|server|fastify|hono|api|subApp|v1)$/i.test(recv) || /Router$|App$/.test(recv)) {
          if (EXPRESS_METHODS.has(prop) && node.arguments.length >= 1) {
            const pStr = getStringLiteralValue(node.arguments[0]);
            if (pStr && pStr.startsWith('/')) {
              const handlerArg = node.arguments[node.arguments.length - 1];
              const handlerName = handlerArg && ts.isIdentifier(handlerArg) ? handlerArg.text : null;
              extraApiRoutes.push({
                receiver: recv,
                method: prop.toUpperCase(),
                route: pStr,
                handlerName,
                path: normalizedRel,
                line: lineOf(sf, node),
              });
            }
          } else if ((prop === 'use' || prop === 'route') && node.arguments.length >= 2) {
            const pref = getStringLiteralValue(node.arguments[0]);
            const mounted = ts.isIdentifier(node.arguments[1]) ? node.arguments[1].text : null;
            if (pref && pref.startsWith('/') && mounted) {
              routerMounts.push({ prefix: pref, targetReceiver: mounted, path: normalizedRel, line: lineOf(sf, node) });
            }
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);

  // 5d. React Router JSX <Route path="..." element={<Comp />} /> (only when file imports react-router / react-router-dom)
  if (importsReactRouter) {
    const walkJsxRoutes = (node, currentPrefix = '') => {
      if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
        const opening = ts.isJsxElement(node) ? node.openingElement : node;
        const tagText = opening.tagName.getText(sf);
        if (tagText === 'Route' || tagText.endsWith('.Route')) {
          let rawPath = null;
          let isIndex = false;
          let compTarget = normalizedRel;
          for (const attr of opening.attributes.properties) {
            if (!ts.isJsxAttribute(attr)) continue;
            const k = attr.name.text;
            if (k === 'path' && attr.initializer) {
              const expr = ts.isJsxExpression(attr.initializer) ? attr.initializer.expression : attr.initializer;
              rawPath = resolveStringLike(expr);
            } else if (k === 'index') {
              isIndex = true;
            } else if ((k === 'element' || k === 'Component' || k === 'component') && attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression && resolveImport) {
              const expr = unwrapExpr(attr.initializer.expression);
              const ident = ts.isIdentifier(expr) ? expr.text : extractJsxTagIdent(expr);
              if (ident && localImports.has(ident)) {
                const hit = resolveImport(localImports.get(ident));
                if (hit) compTarget = hit;
              }
            }
          }
          let nextPrefix = currentPrefix;
          if (rawPath !== null) {
            const c = rawPath.trim();
            nextPrefix = c === '' ? (currentPrefix || '/') : c.startsWith('/') ? (c.replace(/\/+$/, '') || '/') : joinRoutePaths(currentPrefix, c);
          } else if (isIndex) {
            nextPrefix = currentPrefix || '/';
          }
          const before = extraRoutes.length;
          if (ts.isJsxElement(node)) {
            for (const ch of node.children) walkJsxRoutes(ch, nextPrefix);
          }
          const hasChildSame = extraRoutes.slice(before).some((r) => r.route === nextPrefix);
          const isWild = nextPrefix === '*' || nextPrefix === '/*';
          if (!isWild && !hasChildSame && (rawPath !== null || isIndex)) {
            const label = nextPrefix.startsWith('/') ? nextPrefix : '/' + nextPrefix;
            const key = `react-router-jsx|${label}`;
            if (!seenConfigRoutes.has(key)) {
              seenConfigRoutes.add(key);
              extraRoutes.push({ framework: 'react-router', route: label, path: compTarget, line: lineOf(sf, opening) });
            }
          }
          return;
        }
      }
      ts.forEachChild(node, (c) => walkJsxRoutes(c, currentPrefix));
    };
    walkJsxRoutes(sf, '');
  }

  // Apply 1-level local prefix mounts (e.g. app.use('/api', usersRouter) + usersRouter.get('/list', ...))
  if (routerMounts.length && extraApiRoutes.length) {
    const prefixByReceiver = new Map();
    for (const m of routerMounts) prefixByReceiver.set(m.targetReceiver, m.prefix);
    for (const r of extraApiRoutes) {
      const pref = prefixByReceiver.get(r.receiver);
      if (pref) {
        r.route = joinRoutePaths(pref, r.route);
      }
    }
  }

  return {
    isUseServerModule,
    isUseClientModule,
    serverActions,
    actionInvocations,
    extraRoutes,
    extraApiRoutes,
    routerMounts,
    screens,
  };
}

/**
 * Safely reads Next.js `.next/server/server-reference-manifest.json` (read-only, no symlink, <= 512KB)
 * to map a `Next-Action` header ID to an action function name and source file.
 */
export async function resolveNextServerActionId(projectRoot, actionId, graph = null) {
  if (!actionId || typeof actionId !== 'string') return null;
  const cleanId = actionId.trim();
  if (!cleanId) return null;

  if (projectRoot) {
    try {
      const resolvedRoot = await fs.realpath(projectRoot);
      const manifestPath = path.join(resolvedRoot, '.next', 'server', 'server-reference-manifest.json');
      const lst = await fs.lstat(manifestPath);
      if (!lst.isSymbolicLink() && lst.isFile() && lst.size <= MAX_MANIFEST_BYTES) {
        const real = await fs.realpath(manifestPath);
        const rel = path.relative(resolvedRoot, real);
        if (!rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)) {
          const parsed = JSON.parse(await fs.readFile(real, 'utf8'));
          for (const bucket of [parsed?.node, parsed?.edge]) {
            if (bucket && typeof bucket === 'object' && bucket[cleanId]) {
              const entry = bucket[cleanId];
              const workers = entry.workers && typeof entry.workers === 'object' ? Object.values(entry.workers) : [];
              const firstWorker = workers[0] || {};
              return {
                actionId: cleanId,
                name: entry.exportedName || entry.name || firstWorker.name || cleanId.slice(0, 12),
                file: entry.filename || firstWorker.filename || null,
                source: 'next-manifest',
              };
            }
          }
        }
      }
    } catch {
      // Manifest absent or unreadable; fall back to static graph lookup.
    }
  }

  const actions = (graph?.nodes || []).filter((n) => n.kind === 'server-action');
  if (actions.length === 1) {
    return {
      actionId: cleanId,
      name: actions[0].label,
      file: actions[0].path || null,
      line: actions[0].line || 1,
      source: 'static-single-action',
    };
  }
  return {
    actionId: cleanId,
    name: `ServerAction(${cleanId.slice(0, 8)})`,
    file: actions[0]?.path || null,
    line: actions[0]?.line || null,
    source: 'header-only',
  };
}
