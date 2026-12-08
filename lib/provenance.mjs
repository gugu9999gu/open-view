import crypto from 'node:crypto';

const stableId = (key) => 'prov:' + crypto.createHash('sha1').update(String(key)).digest('hex').slice(0, 12);

export const PROVENANCE_DISCLAIMER =
  '정적 후보 없음은 외부 데이터의 업무적 진위를 보증하지 않습니다. STATIC 후보와 OBSERVED 관측을 구분해 확인하세요.';

export function hasExplicitErrorBody(resBody) {
  if (!resBody || typeof resBody !== 'string') return false;
  const trimmed = resBody.trim();
  if (!trimmed.startsWith('{')) return false;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object') return false;
    if (parsed.ok === false || parsed.success === false) return true;
    if (typeof parsed.error === 'string' && parsed.error.trim().length > 0) return true;
    if (parsed.error && typeof parsed.error === 'object') return true;
    if (Array.isArray(parsed.errors) && parsed.errors.length > 0) return true;
    return false;
  } catch {
    return false;
  }
}

export function normalizeStaticFinding(f) {
  if (!f || typeof f !== 'object') return null;
  const kind = String(f.kind || 'sample-candidate');
  const file = f.file ? String(f.file) : null;
  const line = Number.isInteger(f.line) ? f.line : null;

  if (kind === 'fallback-catch-candidate') {
    return {
      id: stableId(`static:${kind}:${file}:${line}:${f.symbol || ''}`),
      basis: 'STATIC',
      kind: 'fallback-catch-candidate',
      provenance: {
        origin: 'fixture',
        environment: 'unknown',
        contentKind: 'synthetic',
        certainty: 'inferred',
      },
      route: f.route || null,
      file,
      line,
      traceId: null,
      summary: `catch 블록에서 오류 전파 없이 폴백 후보(${f.symbol || 'fixture'}) 반환/상태 설정 감지`,
      evidence: [f.reason || 'try 내부 fetch/DB 호출 뒤 catch 블록에서 mock/fixture 심볼 사용'],
    };
  }

  if (kind === 'mock-library-import') {
    return {
      id: stableId(`static:${kind}:${file}:${line}:${f.reason || ''}`),
      basis: 'STATIC',
      kind: 'mock-library-import',
      provenance: {
        origin: 'mock',
        environment: 'unknown',
        contentKind: 'synthetic',
        certainty: 'inferred',
      },
      route: null,
      file,
      line,
      traceId: null,
      summary: `목/테스트 데이터 라이브러리 import (${f.reason || 'mock'}) — 런타임 사용 여부 별도 확인 필요`,
      evidence: [`import '${f.reason || ''}' at ${file || '-'}:${line || 1}`],
    };
  }

  return {
    id: stableId(`static:${kind}:${file}`),
    basis: 'STATIC',
    kind: 'sample-candidate',
    provenance: {
      origin: 'fixture',
      environment: 'unknown',
      contentKind: 'seed',
      certainty: 'inferred',
    },
    route: null,
    file,
    line,
    traceId: null,
    summary: `샘플/목 데이터 후보 경로(${file || '-'}) — 실제 런타임 반환 증거 아님`,
    evidence: [f.reason || 'Mock/fixture/seed path naming; not proof of runtime use.'],
  };
}

export function analyzeProvenance(graph = null, traces = null) {
  const items = [];
  const seen = new Set();
  const push = (item) => {
    if (!item || seen.has(item.id)) return;
    seen.add(item.id);
    items.push(item);
  };

  for (const obs of traces?.provenanceAlerts || []) {
    push({
      ...obs,
      basis: 'OBSERVED',
    });
  }

  for (const f of graph?.findings || []) {
    push(normalizeStaticFinding(f));
  }

  // Sort OBSERVED findings ahead of STATIC candidates
  items.sort((a, b) => {
    if (a.basis !== b.basis) return a.basis === 'OBSERVED' ? -1 : 1;
    return String(a.file || a.route || '').localeCompare(String(b.file || b.route || ''));
  });

  return {
    disclaimer: PROVENANCE_DISCLAIMER,
    counts: {
      total: items.length,
      observed: items.filter((i) => i.basis === 'OBSERVED').length,
      static: items.filter((i) => i.basis === 'STATIC').length,
    },
    items: items.slice(0, 200),
  };
}
