import ts from 'typescript';

const norm = (p) => String(p || '').replace(/\\/g, '/');

const LINK_TAGS = new Set(['Link', 'a', 'NavLink', 'RouterLink']);
const REDIRECT_TAGS = new Set(['Navigate', 'Redirect']);
const SESSION_FNS = new Set([
  'getServerSession',
  'auth',
  'getSession',
  'getUser',
  'currentUser',
  'requireAuth',
  'requireUser',
  'verifySession',
  'getAuth',
]);
const ROLE_FNS = new Set(['hasRole', 'requireRole', 'checkRole', 'assertRole', 'hasPermission', 'requirePermission']);
const GUARD_COMPONENTS = new Set(['ProtectedRoute', 'RequireAuth', 'AuthGuard', 'PrivateRoute', 'RoleGuard', 'AdminGuard']);
const SKIP_HREF_RE = /^(?:#|mailto:|tel:|sms:|javascript:|data:)/i;
const EXTERNAL_URL_RE = /^https?:\/\//i;
const LOGIN_PATH_RE = /\/(?:login|signin|sign-in|auth(?:\/|$))/i;

function lineOfDefault(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function normalizeNavPath(raw) {
  const s = String(raw || '').trim();
  if (!s || SKIP_HREF_RE.test(s)) return null;
  if (EXTERNAL_URL_RE.test(s)) return { target: s, isExternal: true };
  // Strip query string and hash for route matching
  const withoutHash = s.split('#')[0];
  const withoutQuery = withoutHash.split('?')[0].trim();
  if (!withoutQuery) return null;
  if (!withoutQuery.startsWith('/')) {
    return { target: withoutQuery, isExternal: false };
  }
  const cleaned = withoutQuery.length > 1 ? withoutQuery.replace(/\/+$/, '') : '/';
  return { target: cleaned, isExternal: false };
}

function collectLocalStringConsts(sf) {
  const map = new Map();
  const visit = (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      if (ts.isStringLiteral(n.initializer) || ts.isNoSubstitutionTemplateLiteral(n.initializer)) {
        map.set(n.name.text, n.initializer.text);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return map;
}

function resolveExprTarget(expr, sf, localConsts, checker) {
  if (!expr) return { target: null, raw: '', confidence: 'dynamic', isExternal: false };
  if (ts.isParenthesizedExpression(expr)) return resolveExprTarget(expr.expression, sf, localConsts, checker);
  if (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) return resolveExprTarget(expr.expression, sf, localConsts, checker);

  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    const parsed = normalizeNavPath(expr.text);
    if (!parsed) return null;
    return { target: parsed.target, raw: expr.text, confidence: 'exact', isExternal: parsed.isExternal };
  }

  if (ts.isIdentifier(expr)) {
    if (localConsts.has(expr.text)) {
      const val = localConsts.get(expr.text);
      const parsed = normalizeNavPath(val);
      if (!parsed) return null;
      return { target: parsed.target, raw: val, confidence: 'exact', isExternal: parsed.isExternal };
    }
    if (checker) {
      try {
        const ty = checker.getTypeAtLocation(expr);
        if (ty && typeof ty.isStringLiteral === 'function' && ty.isStringLiteral()) {
          const parsed = normalizeNavPath(ty.value);
          if (!parsed) return null;
          return { target: parsed.target, raw: ty.value, confidence: 'exact', isExternal: parsed.isExternal };
        }
      } catch {}
    }
    return { target: null, raw: expr.getText(sf).slice(0, 60), confidence: 'dynamic', isExternal: false };
  }

  if (ts.isTemplateExpression(expr)) {
    let built = expr.head.text;
    for (const sp of expr.templateSpans) {
      built += ':p' + sp.literal.text;
    }
    const parsed = normalizeNavPath(built);
    if (!parsed) return null;
    return { target: parsed.target, raw: expr.getText(sf).slice(0, 80), confidence: 'pattern', isExternal: parsed.isExternal };
  }

  // new URL('/login', req.url)
  if (ts.isNewExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === 'URL' && expr.arguments?.length) {
    return resolveExprTarget(expr.arguments[0], sf, localConsts, checker);
  }

  // Object form: { pathname: '/orders/[id]' }
  if (ts.isObjectLiteralExpression(expr)) {
    for (const prop of expr.properties) {
      if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && (prop.name.text === 'pathname' || prop.name.text === 'path')) {
        return resolveExprTarget(prop.initializer, sf, localConsts, checker);
      }
    }
  }

  return { target: null, raw: expr.getText(sf).slice(0, 60), confidence: 'dynamic', isExternal: false };
}

function extractStringArrayLiterals(node) {
  const out = [];
  if (!node) return out;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    out.push(node.text);
  } else if (ts.isArrayLiteralExpression(node)) {
    for (const el of node.elements) {
      if (ts.isStringLiteral(el) || ts.isNoSubstitutionTemplateLiteral(el)) out.push(el.text);
    }
  }
  return out;
}

export function layoutScopeFromPath(relPath) {
  const p = norm(relPath).replace(/^src\//, '');
  const m = p.match(/^app\/(?:(.+)\/)?(?:layout|_layout)\.[jt]sx?$/i);
  if (!m) return null;
  const dir = m[1] || '';
  const segs = dir
    .split('/')
    .filter(Boolean)
    .filter((s) => !/^\([^)]+\)$/.test(s));
  return '/' + segs.join('/');
}

export function isMiddlewarePath(relPath) {
  const p = norm(relPath).replace(/^src\//, '');
  return /^(?:middleware|proxy)\.[jt]s$/i.test(p);
}

function detectPathNameHint(relPath) {
  const p = norm(relPath);
  const roles = [];
  if (/(?:^|\/)\(?admin\)?(?:\/|$)/i.test(p)) roles.push('admin');
  else if (/(?:^|\/)\(?editor\)?(?:\/|$)/i.test(p)) roles.push('editor');
  else if (/(?:^|\/)\(?moderator\)?(?:\/|$)/i.test(p)) roles.push('moderator');
  if (roles.length) {
    return { level: 'role', roles, confidence: 'name-hint', loginTarget: null, kind: 'path-name-hint', line: 1 };
  }
  if (/(?:^|\/)\((?:auth|protected|private|dashboard)\)(?:\/|$)/i.test(p)) {
    return { level: 'auth', roles: [], confidence: 'name-hint', loginTarget: null, kind: 'route-group-hint', line: 1 };
  }
  return null;
}

/**
 * Extracts static navigation edges & access/auth guards from one TypeScript/JavaScript SourceFile.
 */
export function extractFlowForFile(sf, relPath, { checker = null, lineOf = lineOfDefault } = {}) {
  const rel = norm(relPath);
  const navRefs = [];
  const guardRefs = [];
  const seenNav = new Set();
  const seenGuard = new Set();
  const localConsts = collectLocalStringConsts(sf);
  const isLayout = layoutScopeFromPath(rel) !== null;
  const layoutScope = layoutScopeFromPath(rel);
  const isMiddleware = isMiddlewarePath(rel);
  const middlewareMatchers = [];
  const redirectTargetsInFile = [];

  const addNav = (item) => {
    if (!item) return;
    const key = `${item.via}|${item.target || item.raw}|${item.line}`;
    if (seenNav.has(key)) return;
    seenNav.add(key);
    navRefs.push({ ...item, file: rel });
  };

  const addGuard = (item) => {
    if (!item) return;
    const key = `${item.level}|${(item.roles || []).join(',')}|${item.kind}|${item.line}`;
    if (seenGuard.has(key)) return;
    seenGuard.add(key);
    guardRefs.push({ ...item, file: rel });
  };

  let hasSessionCall = false;
  let sessionCallLine = 0;

  const visit = (n) => {
    // 1. JSX links, redirects, and guard components
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      const tag = n.tagName.getText(sf);
      const shortTag = tag.split('.').pop();
      const line = lineOf(sf, n);

      if (LINK_TAGS.has(shortTag) || REDIRECT_TAGS.has(shortTag) || shortTag === 'form') {
        const attrKey = shortTag === 'form' ? 'action' : (shortTag === 'Link' || shortTag === 'a') ? 'href' : 'to';
        for (const attr of n.attributes.properties) {
          if (!ts.isJsxAttribute(attr)) continue;
          const k = attr.name.text;
          if (k !== attrKey && !(shortTag === 'Link' && k === 'to')) continue;
          let targetExpr = null;
          if (attr.initializer && ts.isStringLiteral(attr.initializer)) {
            targetExpr = attr.initializer;
          } else if (attr.initializer && ts.isJsxExpression(attr.initializer)) {
            targetExpr = attr.initializer.expression;
          }
          // Skip <form action={serverActionFn}> (Server Action, not a page navigation)
          if (shortTag === 'form' && targetExpr && !ts.isStringLiteral(targetExpr) && !ts.isNoSubstitutionTemplateLiteral(targetExpr)) {
            continue;
          }
          const resolved = resolveExprTarget(targetExpr, sf, localConsts, checker);
          if (resolved) {
            const via = REDIRECT_TAGS.has(shortTag) ? 'redirect' : 'link';
            addNav({ ...resolved, via, line });
            if (via === 'redirect' && resolved.target) redirectTargetsInFile.push(resolved.target);
          }
        }
      }

      if (GUARD_COMPONENTS.has(shortTag)) {
        const roles = [];
        let loginTarget = null;
        for (const attr of n.attributes.properties) {
          if (!ts.isJsxAttribute(attr)) continue;
          const k = attr.name.text;
          const expr = attr.initializer && ts.isJsxExpression(attr.initializer)
            ? attr.initializer.expression
            : attr.initializer;
          if (/^roles?$/i.test(k)) {
            roles.push(...extractStringArrayLiterals(expr));
          } else if (/redirect|fallback|login/i.test(k) && expr && (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr))) {
            loginTarget = expr.text;
          }
        }
        addGuard({
          level: roles.length ? 'role' : 'auth',
          roles,
          confidence: 'heuristic',
          loginTarget,
          kind: `<${shortTag}>`,
          line,
        });
      }
    }

    // 2. Call expressions: router.push, navigate, redirect, NextResponse.redirect, mobile nav, auth/role calls
    if (ts.isCallExpression(n)) {
      const line = lineOf(sf, n);
      const expr = n.expression;

      if (ts.isIdentifier(expr)) {
        const fnName = expr.text;
        if (fnName === 'redirect' || fnName === 'permanentRedirect') {
          const resolved = resolveExprTarget(n.arguments[0], sf, localConsts, checker);
          if (resolved) {
            addNav({ ...resolved, via: 'redirect', line });
            if (resolved.target) redirectTargetsInFile.push(resolved.target);
          }
        } else if (fnName === 'navigate') {
          const resolved = resolveExprTarget(n.arguments[0], sf, localConsts, checker);
          if (resolved) {
            const isReplace = n.arguments[1] && /replace\s*:\s*true/.test(n.arguments[1].getText(sf));
            addNav({ ...resolved, via: isReplace ? 'replace' : 'push', line });
          }
        } else if (SESSION_FNS.has(fnName)) {
          hasSessionCall = true;
          if (!sessionCallLine) sessionCallLine = line;
        } else if (ROLE_FNS.has(fnName)) {
          const roles = [];
          for (const arg of n.arguments) roles.push(...extractStringArrayLiterals(arg));
          addGuard({
            level: roles.length ? 'role' : 'auth',
            roles,
            confidence: 'ast',
            loginTarget: null,
            kind: `${fnName}()`,
            line,
          });
        } else if (fnName === 'useSession' && n.arguments[0] && /required\s*:\s*true/.test(n.arguments[0].getText(sf))) {
          addGuard({
            level: 'auth',
            roles: [],
            confidence: 'heuristic',
            loginTarget: null,
            kind: 'useSession({ required: true })',
            line,
          });
        } else if (fnName === 'withAuth' || fnName === 'clerkMiddleware') {
          addGuard({
            level: 'auth',
            roles: [],
            confidence: 'ast',
            loginTarget: null,
            kind: `${fnName}()`,
            line,
          });
        } else if (fnName === 'createRouteMatcher' && n.arguments[0]) {
          middlewareMatchers.push(...extractStringArrayLiterals(n.arguments[0]));
        }
      } else if (ts.isPropertyAccessExpression(expr)) {
        const method = expr.name.text;
        const objText = expr.expression.getText(sf);
        const shortObj = objText.split('.').pop();

        if (
          (method === 'push' || method === 'replace') &&
          /(?:router|Router|navigation)$/i.test(shortObj) &&
          n.arguments.length >= 1
        ) {
          const resolved = resolveExprTarget(n.arguments[0], sf, localConsts, checker);
          if (resolved) addNav({ ...resolved, via: method, line });
        } else if (
          (method === 'navigate' || method === 'reset') &&
          /navigation$/i.test(shortObj) &&
          n.arguments.length >= 1
        ) {
          const resolved = resolveExprTarget(n.arguments[0], sf, localConsts, checker);
          if (resolved) addNav({ ...resolved, via: 'mobile', line });
        } else if (method === 'redirect' && (shortObj === 'NextResponse' || shortObj === 'res' || shortObj === 'response' || shortObj === 'reply')) {
          const arg = n.arguments.length >= 2 && ts.isNumericLiteral(n.arguments[0]) ? n.arguments[1] : n.arguments[0];
          const resolved = resolveExprTarget(arg, sf, localConsts, checker);
          if (resolved) {
            addNav({ ...resolved, via: 'redirect', line });
            if (resolved.target) redirectTargetsInFile.push(resolved.target);
          }
        } else if (method === 'pushState' && /history$/i.test(shortObj) && n.arguments.length >= 3) {
          const resolved = resolveExprTarget(n.arguments[2], sf, localConsts, checker);
          if (resolved) addNav({ ...resolved, via: 'push', line });
        } else if ((method === 'assign' || method === 'replace') && /location$/i.test(shortObj) && n.arguments.length >= 1) {
          const resolved = resolveExprTarget(n.arguments[0], sf, localConsts, checker);
          if (resolved) addNav({ ...resolved, via: method === 'replace' ? 'replace' : 'push', line });
        } else if (method === 'includes' && /roles$/i.test(shortObj) && n.arguments[0]) {
          const roles = extractStringArrayLiterals(n.arguments[0]);
          if (roles.length) {
            addGuard({ level: 'role', roles, confidence: 'ast', loginTarget: null, kind: 'roles.includes()', line });
          }
        } else if (SESSION_FNS.has(method)) {
          hasSessionCall = true;
          if (!sessionCallLine) sessionCallLine = line;
        } else if (ROLE_FNS.has(method)) {
          const roles = [];
          for (const arg of n.arguments) roles.push(...extractStringArrayLiterals(arg));
          addGuard({ level: roles.length ? 'role' : 'auth', roles, confidence: 'ast', loginTarget: null, kind: `${method}()`, line });
        }
      }
    }

    // 3. Binary expressions: location.href = '/x', role === 'admin', role !== 'admin'
    if (ts.isBinaryExpression(n)) {
      const line = lineOf(sf, n);
      if (n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(n.left)) {
        const leftText = n.left.getText(sf);
        if (/(?:^|\.)location\.href$/.test(leftText)) {
          const resolved = resolveExprTarget(n.right, sf, localConsts, checker);
          if (resolved) addNav({ ...resolved, via: 'push', line });
        }
      } else if (
        n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        n.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
        n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
        n.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken
      ) {
        const lText = n.left.getText(sf);
        const rText = n.right.getText(sf);
        if (/(?:^|\.)role$/i.test(lText) && (ts.isStringLiteral(n.right) || ts.isNoSubstitutionTemplateLiteral(n.right))) {
          addGuard({
            level: 'role',
            roles: [n.right.text],
            confidence: 'ast',
            loginTarget: null,
            kind: `role ${n.operatorToken.getText(sf)} "${n.right.text}"`,
            line,
          });
        } else if (/(?:^|\.)role$/i.test(rText) && (ts.isStringLiteral(n.left) || ts.isNoSubstitutionTemplateLiteral(n.left))) {
          addGuard({
            level: 'role',
            roles: [n.left.text],
            confidence: 'ast',
            loginTarget: null,
            kind: `role ${n.operatorToken.getText(sf)} "${n.left.text}"`,
            line,
          });
        }
      }
    }

    // 4. Middleware `export const config = { matcher: [...] }`
    if (isMiddleware && ts.isPropertyAssignment(n) && ts.isIdentifier(n.name) && n.name.text === 'matcher') {
      middlewareMatchers.push(...extractStringArrayLiterals(n.initializer));
    }

    // 5. `next.config.*` redirects() object literals: { source: '/a', destination: '/b' }
    if (/next\.config\.[cm]?[jt]s$/i.test(rel) && ts.isObjectLiteralExpression(n)) {
      let src = null;
      let dst = null;
      for (const prop of n.properties) {
        if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) continue;
        if (prop.name.text === 'source' && ts.isStringLiteral(prop.initializer)) src = prop.initializer.text;
        if (prop.name.text === 'destination' && ts.isStringLiteral(prop.initializer)) dst = prop.initializer.text;
      }
      if (src && dst) {
        const parsed = normalizeNavPath(dst);
        if (parsed) {
          addNav({
            sourceOverride: src,
            target: parsed.target,
            raw: dst,
            via: 'redirect',
            confidence: 'exact',
            isExternal: parsed.isExternal,
            line: lineOf(sf, n),
          });
        }
      }
    }

    ts.forEachChild(n, visit);
  };

  visit(sf);

  const loginTarget = redirectTargetsInFile.find((t) => LOGIN_PATH_RE.test(t)) || redirectTargetsInFile[0] || null;
  if (hasSessionCall && !guardRefs.some((g) => g.level === 'role' || g.level === 'auth')) {
    addGuard({
      level: 'auth',
      roles: [],
      confidence: 'ast',
      loginTarget,
      kind: 'session-check',
      line: sessionCallLine || 1,
    });
  } else if (loginTarget) {
    for (const g of guardRefs) {
      if (!g.loginTarget) g.loginTarget = loginTarget;
    }
  }

  // Name-hint fallback (never overrides AST/heuristic guards, never marks blocked on its own)
  if (!guardRefs.length) {
    const hint = detectPathNameHint(rel);
    if (hint) addGuard(hint);
  }

  return {
    navRefs,
    guardRefs,
    isLayout,
    layoutScope,
    isMiddleware,
    middlewareMatchers: [...new Set(middlewareMatchers)],
  };
}

function lineAt(text, idx) {
  let line = 1;
  for (let i = 0; i < idx; i++) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

/**
 * Extracts heuristic mobile navigation references from Dart, Kotlin/Java, or Swift source text.
 */
export function extractMobileNavRefs(cleanText, relPath, platform) {
  const file = norm(relPath);
  const refs = [];
  const seen = new Set();
  const push = (target, via, idx, confidence = 'exact') => {
    const t = String(target || '').trim();
    if (!t) return;
    const line = lineAt(cleanText, idx);
    const key = `${via}|${t}|${line}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({ file, target: t, raw: t, via, confidence, isExternal: false, line });
  };

  if (platform === 'flutter') {
    for (const m of cleanText.matchAll(/\b(?:context|GoRouter\.of\([^)]*\))\.(?:go|push|replace)\s*\(\s*['"]([^'"]+)['"]/g)) {
      push(m[1], 'mobile', m.index, m[1].includes('$') ? 'pattern' : 'exact');
    }
    for (const m of cleanText.matchAll(/\bNavigator\.(?:of\([^)]*\)\.)?push(?:Replacement)?Named\s*\([^,)]*,\s*['"]([^'"]+)['"]|\bNavigator\.pushNamed\s*\([^,)]*,\s*['"]([^'"]+)['"]/g)) {
      push(m[1] || m[2], 'mobile', m.index, 'exact');
    }
    for (const m of cleanText.matchAll(/\bMaterialPageRoute\s*\([^)]*?=>\s*(?:const\s+)?([A-Z][A-Za-z0-9_]*)\s*\(/g)) {
      push(m[1], 'mobile', m.index, 'exact');
    }
  } else if (platform === 'android') {
    for (const m of cleanText.matchAll(/\bnavController\.navigate\s*\(\s*["']([^"']+)["']/g)) {
      const raw = m[1];
      const normalized = raw.startsWith('/') ? raw : '/' + raw;
      push(normalized.replace(/\$\{?[^/}]+\}?/g, ':p'), 'mobile', m.index, raw.includes('$') ? 'pattern' : 'exact');
    }
    for (const m of cleanText.matchAll(/\bIntent\s*\([^,]+,\s*([A-Z][A-Za-z0-9_]*)::(?:class\.java|class)\b/g)) {
      push(m[1], 'mobile', m.index, 'exact');
    }
  } else if (platform === 'ios') {
    for (const m of cleanText.matchAll(/\bNavigationLink\s*\([^)]*?destination\s*:\s*([A-Z][A-Za-z0-9_]*)\s*\(/g)) {
      push(m[1], 'mobile', m.index, 'exact');
    }
  }
  return refs;
}
