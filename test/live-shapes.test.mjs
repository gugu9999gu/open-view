import test from 'node:test';
import assert from 'node:assert/strict';
import { extractCoords, pickEntityIdKey, classifyShape, diffEntities } from '../public/js/live-shapes.mjs';

test('live-shapes classifies timers, counters, numbers, state ribbons, text, kv metrics, 2D points, polylines, entity tables, 60% coord maps, and high-entity aggregations', () => {
  // Timer (monotonically decreasing)
  const timer = classifyShape([60, 58, 56, 54]);
  assert.equal(timer.kind, 'timer');
  assert.ok(timer.hints.stepsToZero > 0);

  // Counter (monotonically increasing)
  assert.equal(classifyShape([10, 25, 40, 65]).kind, 'counter');

  // General fluctuating number
  assert.equal(classifyShape([10, 15, 12, 18]).kind, 'number');

  // State ribbon (boolean & <= 8 enum strings)
  assert.equal(classifyShape([true, false, true]).kind, 'state-ribbon');
  assert.equal(classifyShape(['OPEN', 'VOLATILE', 'OPEN']).kind, 'state-ribbon');

  // 2D point
  assert.deepEqual(extractCoords({ position: { x: 12, y: 34 } }), { x: 12, y: 34 });
  assert.equal(classifyShape([{ x: 5, y: 9 }]).kind, 'point-2d');

  // Polyline
  assert.equal(classifyShape([[[0, 0], [10, 10], [20, 5]]]).kind, 'polyline');

  // Entity array with >= 60% coords -> entity-map
  const withCoords = [
    { id: 'E1', hp: 80, x: 10, y: 20 },
    { id: 'E2', hp: 50, x: 30, y: 40 },
    { id: 'E3', hp: 90 },
  ];
  const mapShape = classifyShape([withCoords]);
  assert.equal(mapShape.kind, 'entity-map');
  assert.equal(mapShape.hints.idKey, 'id');

  // Entity array with < 60% coords -> entity-table
  const noCoords = [
    { symbol: 'NVDA', price: 142.5 },
    { symbol: 'AAPL', price: 229.1 },
    { symbol: 'TSLA', price: 348.2, x: 1, y: 2 },
  ];
  const tblShape = classifyShape([noCoords]);
  assert.equal(tblShape.kind, 'entity-table');
  assert.equal(tblShape.hints.idKey, 'symbol');

  // High-entity aggregated structure
  const aggShape = classifyShape([{
    __ovAgg: true,
    total: 1200,
    groups: { goblin: 520, orc: 310 },
    sample: [{ id: 'B1', x: 10, y: 20 }, { id: 'B2', x: 30, y: 40 }],
  }]);
  assert.equal(aggShape.kind, 'entity-agg');
  assert.equal(aggShape.hints.hasCoords, true);
  assert.equal(aggShape.hints.total, 1200);

  // pickEntityIdKey rejects low-uniqueness keys
  assert.equal(pickEntityIdKey([{ id: 'dup' }, { id: 'dup' }, { id: 'dup' }]), null);

  // Entity diff marks added, changed, and removed
  const diff = diffEntities(
    [{ id: 'E1', hp: 80 }, { id: 'E2', hp: 50 }],
    [{ id: 'E1', hp: 60 }, { id: 'E3', hp: 100 }],
    'id',
  );
  assert.equal(diff.rows.find((r) => r.id === 'E1').status, 'changed');
  assert.deepEqual(diff.rows.find((r) => r.id === 'E1').changedKeys, ['hp']);
  assert.equal(diff.rows.find((r) => r.id === 'E3').status, 'added');
  assert.equal(diff.removed[0].id, 'E2');
});
