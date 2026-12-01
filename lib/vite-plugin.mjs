import { injectJsxSourceAttributes } from './source-loader.mjs';

export function openViewVitePlugin({ rootDir = process.cwd() } = {}) {
  return {
    name: 'open-view-jsx-source-tagger',
    apply: 'serve',
    enforce: 'pre',
    transform(code, id) {
      const cleanId = String(id || '').split('?')[0];
      if (!/\.(tsx|jsx)$/i.test(cleanId) || cleanId.includes('node_modules')) {
        return null;
      }
      const next = injectJsxSourceAttributes(code, cleanId, rootDir);
      if (next === code) return null;
      return { code: next, map: null };
    },
  };
}
