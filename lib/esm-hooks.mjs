// Fallback ESM loader hooks for Node 22.0-22.14 (Node 22.15+ uses Module.registerHooks in preload.mjs).
function detectPkg(specifier, url = '') {
  const s = String(specifier || '');
  const u = String(url || '');
  if (s === 'postgres' || /[\\/]node_modules[\\/]postgres[\\/]/.test(u)) return 'postgres';
  if (s === 'pg' || /[\\/]node_modules[\\/]pg[\\/]/.test(u)) return 'pg';
  if (s === '@prisma/client' || /[\\/]node_modules[\\/]@prisma[\\/]client[\\/]/.test(u)) return 'prisma';
  if (s === 'mysql2' || s === 'mysql2/promise' || /[\\/]node_modules[\\/]mysql2[\\/]/.test(u)) return 'mysql2';
  if (s === 'better-sqlite3' || /[\\/]node_modules[\\/]better-sqlite3[\\/]/.test(u)) return 'better-sqlite3';
  if (s === 'ioredis' || s === 'redis' || /[\\/]node_modules[\\/](?:ioredis|redis)[\\/]/.test(u)) return 'redis';
  if (s === 'mongodb' || /[\\/]node_modules[\\/]mongodb[\\/]/.test(u)) return 'mongodb';
  if (s === '@neondatabase/serverless' || /[\\/]node_modules[\\/]@neondatabase[\\/]serverless[\\/]/.test(u)) return 'neon';
  return null;
}

export async function resolve(specifier, context, nextResolve) {
  if (context?.parentURL && context.parentURL.includes('ov_raw=1')) {
    return nextResolve(specifier, context);
  }
  const resolved = await nextResolve(specifier, context);
  if (!resolved?.url || resolved.url.includes('ov_raw=1') || resolved.url.includes('ov_hook=')) return resolved;
  const pkg = detectPkg(specifier, resolved.url);
  if (pkg) {
    return {
      ...resolved,
      shortCircuit: true,
      url: `${resolved.url}${resolved.url.includes('?') ? '&' : '?'}ov_hook=${pkg}`,
    };
  }
  return resolved;
}

export async function load(url, context, nextLoad) {
  const m = /[?&]ov_hook=(postgres|pg|prisma|mysql2|better-sqlite3|redis|mongodb|neon)\b/.exec(url);
  if (!m) return nextLoad(url, context);
  const pkg = m[1];
  const rawUrl = url.replace(/([?&])ov_hook=[a-z0-9-]+\b&?/, '$1').replace(/[?&]$/, '');
  const rawTarget = `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}ov_raw=1`;
  const preloadUrl = new URL('./preload.mjs', import.meta.url).href;
  let source;
  if (pkg === 'postgres') {
    source = `import * as orig from ${JSON.stringify(rawTarget)};\nimport { __wrapEsmModuleForHook } from ${JSON.stringify(preloadUrl)};\nconst wrapped = __wrapEsmModuleForHook('postgres', orig);\nexport default wrapped.default;\nexport * from ${JSON.stringify(rawTarget)};\n`;
  } else if (pkg === 'pg') {
    source = `import * as orig from ${JSON.stringify(rawTarget)};\nimport { __wrapEsmModuleForHook } from ${JSON.stringify(preloadUrl)};\nconst wrapped = __wrapEsmModuleForHook('pg', orig);\nexport default wrapped.default;\nexport const Client = wrapped.Client;\nexport const Pool = wrapped.Pool;\nexport * from ${JSON.stringify(rawTarget)};\n`;
  } else if (pkg === 'prisma') {
    source = `import * as orig from ${JSON.stringify(rawTarget)};\nimport { __wrapEsmModuleForHook } from ${JSON.stringify(preloadUrl)};\nconst wrapped = __wrapEsmModuleForHook('prisma', orig);\nexport const PrismaClient = wrapped.PrismaClient;\nexport * from ${JSON.stringify(rawTarget)};\n`;
  } else if (pkg === 'neon') {
    source = `import * as orig from ${JSON.stringify(rawTarget)};\nimport { __wrapEsmModuleForHook } from ${JSON.stringify(preloadUrl)};\nconst wrapped = __wrapEsmModuleForHook('neon', orig);\nexport const neon = wrapped.neon;\nexport * from ${JSON.stringify(rawTarget)};\n`;
  } else {
    source = `import * as orig from ${JSON.stringify(rawTarget)};\nimport { __wrapEsmModuleForHook } from ${JSON.stringify(preloadUrl)};\nconst wrapped = __wrapEsmModuleForHook(${JSON.stringify(pkg)}, orig);\nexport default wrapped.default || wrapped;\nexport * from ${JSON.stringify(rawTarget)};\n`;
  }
  return {
    format: 'module',
    shortCircuit: true,
    source,
  };
}
