import { injectJsxSourceAttributes, instrumentIncludeFrom, instrumentSource } from './source-loader.mjs';

export function openViewVitePlugin({ rootDir = process.cwd(), instrument = false } = {}) {
  const include = instrumentIncludeFrom(instrument);
  return {
    name: 'open-view-jsx-source-tagger',
    apply: 'serve',
    enforce: 'pre',
    transform(code, id) {
      const cleanId = String(id || '').split('?')[0];
      if (cleanId.includes('node_modules')) return null;
      let next = /\.(tsx|jsx)$/i.test(cleanId) ? injectJsxSourceAttributes(code, cleanId, rootDir) : code;
      if (include) next = instrumentSource(next, cleanId, { rootDir, include });
      if (next === code) return null;
      return { code: next, map: null };
    },
  };
}
