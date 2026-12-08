// Pure data-shape classifier and entity diff utilities for real-time watched values.

const ID_CANDIDATE_KEYS = ['id', 'key', 'uid', '_id', 'symbol', 'name'];

/** Extracts a numeric 2D coordinate pair from {x,y}, {x,y,z}, {lat,lng}, {position:{x,y}}, or [x,y]. */
export function extractCoords(val) {
  if (!val || typeof val !== 'object') return null;
  if (Array.isArray(val)) {
    if (val.length >= 2 && typeof val[0] === 'number' && typeof val[1] === 'number' && Number.isFinite(val[0]) && Number.isFinite(val[1])) {
      return { x: val[0], y: val[1] };
    }
    return null;
  }
  if (typeof val.x === 'number' && typeof val.y === 'number' && Number.isFinite(val.x) && Number.isFinite(val.y)) {
    return { x: val.x, y: val.y };
  }
  if (typeof val.lng === 'number' && typeof val.lat === 'number' && Number.isFinite(val.lng) && Number.isFinite(val.lat)) {
    return { x: val.lng, y: val.lat };
  }
  if (val.position && typeof val.position === 'object') {
    return extractCoords(val.position);
  }
  if (val.pos && typeof val.pos === 'object') {
    return extractCoords(val.pos);
  }
  return null;
}

/** Picks an identifier key from an array of objects when >= 90% of elements have unique values. */
export function pickEntityIdKey(rows) {
  if (!Array.isArray(rows) || !rows.length) return null;
  for (const k of ID_CANDIDATE_KEYS) {
    const vals = new Set();
    let present = 0;
    for (const r of rows) {
      if (r && typeof r === 'object' && r[k] !== undefined && r[k] !== null && r[k] !== '') {
        present += 1;
        vals.add(String(r[k]));
      }
    }
    if (present === rows.length && vals.size / rows.length >= 0.9) return k;
  }
  return null;
}

/** Picks up to 8 most frequent primitive display columns for an entity array. */
export function pickEntityColumns(rows, idKey = null) {
  const counts = new Map();
  for (const r of rows || []) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    for (const [k, v] of Object.entries(r)) {
      if (v === null || v === undefined || typeof v !== 'object') {
        counts.set(k, (counts.get(k) || 0) + 1);
      }
    }
  }
  const cols = [...counts.entries()]
    .sort((a, b) => (a[0] === idKey ? -1 : b[0] === idKey ? 1 : b[1] - a[1]))
    .map(([k]) => k)
    .slice(0, 8);
  return cols;
}

/** Classifies a series of samples (oldest -> newest) into a concrete visualization shape. */
export function classifyShape(samples) {
  const arr = Array.isArray(samples) ? samples.filter((v) => v !== undefined) : [];
  if (!arr.length) return { kind: 'empty', hints: {} };
  const latest = arr[arr.length - 1];

  if (typeof latest === 'number' && Number.isFinite(latest)) {
    const nums = arr.filter((v) => typeof v === 'number' && Number.isFinite(v));
    let monoDec = nums.length >= 3;
    let monoInc = nums.length >= 3;
    let anyChange = false;
    for (let i = 1; i < nums.length; i++) {
      if (nums[i] > nums[i - 1]) monoDec = false;
      if (nums[i] < nums[i - 1]) monoInc = false;
      if (nums[i] !== nums[i - 1]) anyChange = true;
    }
    const min = Math.min(...nums);
    const max = Math.max(...nums);
    const delta = nums.length >= 2 ? nums[nums.length - 1] - nums[nums.length - 2] : 0;
    if (monoDec && anyChange && latest >= 0) {
      const avgStep = (nums[0] - nums[nums.length - 1]) / Math.max(1, nums.length - 1);
      const stepsToZero = avgStep > 0 ? latest / avgStep : null;
      return { kind: 'timer', hints: { min, max, delta, stepsToZero } };
    }
    if (monoInc && anyChange) {
      return { kind: 'counter', hints: { min, max, delta } };
    }
    return { kind: 'number', hints: { min, max, delta } };
  }

  if (typeof latest === 'boolean') {
    return { kind: 'state-ribbon', hints: { distinct: 2 } };
  }

  if (typeof latest === 'string') {
    const uniq = new Set(arr.filter((v) => typeof v === 'string'));
    if (uniq.size <= 8 && latest.length <= 24) {
      return { kind: 'state-ribbon', hints: { distinct: uniq.size, values: [...uniq] } };
    }
    let changes = 0;
    for (let i = 1; i < arr.length; i++) if (arr[i] !== arr[i - 1]) changes += 1;
    return { kind: 'text', hints: { changes } };
  }

  if (latest && typeof latest === 'object' && !Array.isArray(latest)) {
    if (latest.__ovAgg === true && Array.isArray(latest.sample)) {
      const withCoords = latest.sample.filter((it) => Boolean(extractCoords(it))).length;
      const hasCoords = latest.sample.length > 0 && withCoords / latest.sample.length >= 0.6;
      return {
        kind: 'entity-agg',
        hints: {
          total: Number(latest.total) || latest.sample.length,
          groups: latest.groups || {},
          hasCoords,
          idKey: pickEntityIdKey(latest.sample),
          columns: pickEntityColumns(latest.sample, pickEntityIdKey(latest.sample)),
        },
      };
    }
    if (extractCoords(latest)) {
      return { kind: 'point-2d', hints: { coords: extractCoords(latest) } };
    }
    const entries = Object.entries(latest);
    const numericKeys = entries.filter(([, v]) => typeof v === 'number' && Number.isFinite(v)).map(([k]) => k).slice(0, 12);
    if (numericKeys.length > 0) {
      return { kind: 'kv-metrics', hints: { keys: numericKeys } };
    }
    return { kind: 'json', hints: {} };
  }

  if (Array.isArray(latest)) {
    if (!latest.length) return { kind: 'entity-table', hints: { idKey: null, columns: [] } };
    if (latest.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      return { kind: 'number-array', hints: { len: latest.length } };
    }
    if (latest.every((v) => Array.isArray(v) && Boolean(extractCoords(v)))) {
      return { kind: 'polyline', hints: { len: latest.length } };
    }
    const objs = latest.filter((v) => v && typeof v === 'object' && !Array.isArray(v));
    if (objs.length / latest.length >= 0.8) {
      const idKey = pickEntityIdKey(objs);
      const columns = pickEntityColumns(objs, idKey);
      const coordCount = objs.filter((o) => Boolean(extractCoords(o))).length;
      const coordRatio = coordCount / objs.length;
      if (coordRatio >= 0.6) {
        return { kind: 'entity-map', hints: { idKey, columns, coordRatio } };
      }
      return { kind: 'entity-table', hints: { idKey, columns, coordRatio } };
    }
    return { kind: 'json', hints: {} };
  }

  return { kind: 'json', hints: {} };
}

/** Computes added / removed / changed field diff between two entity array snapshots. */
export function diffEntities(prevRows = [], nextRows = [], idKey = null) {
  const keyOf = (row, idx) => (idKey && row && row[idKey] !== undefined ? String(row[idKey]) : `#${idx}`);
  const prevMap = new Map();
  (prevRows || []).forEach((r, i) => prevMap.set(keyOf(r, i), r));
  const nextIds = new Set();
  const rows = [];

  (nextRows || []).forEach((r, i) => {
    const id = keyOf(r, i);
    nextIds.add(id);
    const old = prevMap.get(id);
    const changedKeys = [];
    if (old && r && typeof r === 'object') {
      for (const [k, v] of Object.entries(r)) {
        if (typeof v !== 'object' && old[k] !== v) changedKeys.push(k);
      }
    }
    rows.push({
      id,
      row: r,
      status: old ? (changedKeys.length ? 'changed' : 'same') : 'added',
      changedKeys,
    });
  });

  const removed = [];
  for (const [id, old] of prevMap.entries()) {
    if (!nextIds.has(id)) {
      removed.push({ id, row: old, status: 'removed', changedKeys: [] });
    }
  }
  return { rows, removed };
}
