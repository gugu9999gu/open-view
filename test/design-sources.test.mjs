import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  scanDesignSources,
  classifyDesignElements,
  sanitizeDesignHtml,
  sanitizeDesignSnapshot,
} from '../lib/design-scanner.mjs';
import { createServer } from '../server.mjs';

test('design-scanner detects Tailwind, CSS Module, Global CSS, Inline and prevents false-positive duplicates on shared containers/wrappers', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-design-test-'));
  try {
    await fs.mkdir(path.join(dir, 'src/components/ui'), { recursive: true });
    await fs.mkdir(path.join(dir, 'src/app/bookings'), { recursive: true });
    await fs.mkdir(path.join(dir, 'src/app/analytics'), { recursive: true });

    await fs.writeFile(path.join(dir, 'tailwind.config.ts'), 'export default { content: ["./src/**/*.{ts,tsx}"] };\n');
    await fs.writeFile(
      path.join(dir, 'src/app/globals.css'),
      ':root { --brand-primary: #4f46e5; --surface-card: #ffffff; }\n.card-shell { border-radius: 12px; border: 1px solid #e2e8f0; }\n'
    );
    await fs.writeFile(
      path.join(dir, 'src/app/analytics/PeriodPicker.module.css'),
      '.grid { display: grid; grid-template-columns: repeat(7, 1fr); gap: 4px; }\n.active { background: #2563eb; color: #fff; }\n'
    );

    // 1. Shared component used on BOTH pages with different variables/handlers
    await fs.writeFile(
      path.join(dir, 'src/components/ui/MetricCard.tsx'),
      `export function MetricCard({ title, value, onInspect }: any) {
        return (
          <article className="rounded-xl border bg-white p-4 shadow-sm">
            <header className="flex items-center justify-between">
              <span className="text-xs text-slate-500">{title}</span>
              <button onClick={onInspect}>상세</button>
            </header>
            <strong className="text-2xl font-bold">{value}</strong>
          </article>
        );
      }\n`
    );

    // 2. Genuine duplicate custom Calendar A (Tailwind) vs Calendar B (CSS Module)
    await fs.writeFile(
      path.join(dir, 'src/app/bookings/BookingCalendar.tsx'),
      `export function BookingCalendar({ days, selected, onPick }: any) {
        return (
          <section className="rounded-xl border bg-white p-3">
            <header className="flex justify-between font-semibold"><span>2026년 12월</span><button type="button">다음</button></header>
            <div role="grid" className="grid grid-cols-7 gap-1 text-center">
              <span>일</span><span>월</span><span>화</span>
              {days.map((d: number) => <button key={d} onClick={() => onPick(d)} className={selected.includes(d) ? 'bg-indigo-600 text-white rounded-lg' : 'rounded-lg'}>{d}</button>)}
            </div>
          </section>
        );
      }\n`
    );
    await fs.writeFile(
      path.join(dir, 'src/app/analytics/PeriodPicker.tsx'),
      `import styles from './PeriodPicker.module.css';
      export function PeriodPicker({ dates, range, onSelectRange }: any) {
        return (
          <section className="rounded-xl border bg-white p-3">
            <header className="flex justify-between font-semibold"><span>기간 선택</span><button type="button">이동</button></header>
            <div role="grid" className={styles.grid}>
              <span>일</span><span>월</span><span>화</span>
              {dates.map((d: number) => <button key={d} onClick={() => onSelectRange(d)} className={range.includes(d) ? styles.active : 'rounded-lg'}>{d}</button>)}
            </div>
          </section>
        );
      }\n`
    );

    // 3. Shared container/class ONLY across Page A & Page B with totally different inner widgets -> NOT duplicate
    await fs.writeFile(
      path.join(dir, 'src/app/bookings/page.tsx'),
      `import { MetricCard } from '@/components/ui/MetricCard';
      import { BookingCalendar } from './BookingCalendar';
      export default function BookingsPage() {
        const count = 128;
        const handleBookingInspect = () => {};
        return (
          <main className="p-6 space-y-4">
            <div className="rounded-xl border bg-white p-4">
              <MetricCard title="예약 건수" value={count} onInspect={handleBookingInspect} />
              <BookingCalendar days={[1,2,3]} selected={[2]} onPick={handleBookingInspect} />
            </div>
          </main>
        );
      }\n`
    );
    await fs.writeFile(
      path.join(dir, 'src/app/analytics/page.tsx'),
      `import { MetricCard } from '@/components/ui/MetricCard';
      import { PeriodPicker } from './PeriodPicker';
      export default function AnalyticsPage() {
        const revenue = 480000;
        const handleRevenueClick = () => {};
        return (
          <main className="p-6 space-y-4" style={{ maxWidth: 960 }}>
            <div className="rounded-xl border bg-white p-4">
              <MetricCard title="매출 합계" value={revenue} onInspect={handleRevenueClick} />
              <PeriodPicker dates={[1,2,3]} range={[1,2]} onSelectRange={handleRevenueClick} />
              <table><thead><tr><th>채널</th></tr></thead><tbody><tr><td>Direct</td></tr></tbody></table>
            </div>
          </main>
        );
      }\n`
    );

    const res = await scanDesignSources(dir);
    assert.equal(res.summary.stylingStack.tailwind, true);
    assert.equal(res.summary.stylingStack.cssModules, true);
    assert.equal(res.summary.stylingStack.globalCss, true);
    assert.equal(res.summary.stylingStack.inline, true);

    const metricCard = res.items.find((i) => i.symbol === 'MetricCard');
    assert.ok(metricCard, 'Expected MetricCard in scanned items');
    assert.equal(metricCard.reuseStatus, 'shared');
    assert.deepEqual(metricCard.pages.sort(), ['/analytics', '/bookings']);

    const calA = res.items.find((i) => i.symbol === 'BookingCalendar');
    const calB = res.items.find((i) => i.symbol === 'PeriodPicker');
    assert.ok(calA && calB, 'Expected both BookingCalendar and PeriodPicker');
    assert.equal(calA.reuseStatus, 'duplicate');
    assert.equal(calA.pairId, calB.id);
    assert.ok(calA.similarity >= 80, `Expected >= 80 similarity, got ${calA.similarity}`);
    assert.ok(calA.styleTags.includes('Tailwind'));
    assert.ok(calB.styleTags.includes('CSS Module'));

    // Page components wrapping shared MetricCard must NOT be falsely flagged as duplicate of each other
    const pageItems = res.items.filter((i) => i.file.endsWith('page.tsx'));
    assert.ok(pageItems.every((p) => p.reuseStatus !== 'duplicate'), 'Route pages sharing containers/components must not be flagged as duplicate');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('classifyDesignElements protects shared containers and shared wrappers with different variables/handlers', () => {
  const items = [
    {
      id: 'c1',
      name: 'ContainerA',
      symbol: 'ContainerA',
      kind: 'card',
      file: 'src/app/a/page.tsx',
      line: 10,
      pages: ['/a'],
      styleTags: ['Tailwind'],
      sharedComponentImports: ['src/components/Shell.tsx::Shell'],
      tagSeq: ['div', 'section', 'header', 'h2', 'p'],
      classTokens: ['rounded-xl', 'border', 'bg-white', 'p-4'],
      nodeCount: 5,
      rect: { w: 400, h: 200 },
    },
    {
      id: 'c2',
      name: 'ContainerB',
      symbol: 'ContainerB',
      kind: 'card',
      file: 'src/app/b/page.tsx',
      line: 12,
      pages: ['/b'],
      styleTags: ['Tailwind'],
      sharedComponentImports: ['src/components/Shell.tsx::Shell'],
      tagSeq: ['div', 'section', 'header', 'h2', 'p'],
      classTokens: ['rounded-xl', 'border', 'bg-white', 'p-4'],
      nodeCount: 5,
      rect: { w: 400, h: 200 },
    },
    {
      id: 'g1',
      name: 'BoxOne',
      symbol: 'BoxOne',
      kind: 'card',
      file: 'src/app/x/BoxOne.tsx',
      line: 5,
      pages: ['/x'],
      styleTags: ['Tailwind'],
      sharedComponentImports: [],
      tagSeq: ['div', 'span'], // < 4 nodes generic container
      classTokens: ['rounded-xl', 'border', 'bg-white', 'p-4'],
      nodeCount: 2,
      rect: { w: 300, h: 120 },
    },
    {
      id: 'g2',
      name: 'BoxTwo',
      symbol: 'BoxTwo',
      kind: 'card',
      file: 'src/app/y/BoxTwo.tsx',
      line: 5,
      pages: ['/y'],
      styleTags: ['Tailwind'],
      sharedComponentImports: [],
      tagSeq: ['div', 'span'],
      classTokens: ['rounded-xl', 'border', 'bg-white', 'p-4'],
      nodeCount: 2,
      rect: { w: 300, h: 120 },
    },
  ];
  classifyDesignElements(items);
  assert.equal(items[0].reuseStatus, 'shared-wrapper');
  assert.equal(items[1].reuseStatus, 'shared-wrapper');
  assert.equal(items[2].reuseStatus, 'unique');
  assert.equal(items[3].reuseStatus, 'unique');
});

test('sanitizeDesignSnapshot strips scripts/handlers/PII and GET /api/design-sources returns live snapshot merged data', async () => {
  const dirtyHtml =
    '<div onclick="alert(1)"><script>evil()</script><a href="javascript:alert(2)">x</a><input value="Secret123!" placeholder="이름"><span>user@test.com 010-1234-5678 2026120299999</span></div>';
  const cleaned = sanitizeDesignHtml(dirtyHtml);
  assert.ok(!cleaned.includes('<script'));
  assert.ok(!cleaned.includes('onclick='));
  assert.ok(!cleaned.includes('javascript:'));
  assert.ok(!cleaned.includes('Secret123!'));
  assert.ok(!cleaned.includes('user@test.com'));
  assert.ok(!cleaned.includes('010-1234-5678'));

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-design-srv-'));
  await fs.mkdir(path.join(dir, 'src/app'), { recursive: true });
  await fs.writeFile(path.join(dir, 'src/app/globals.css'), ':root { --brand: #111; }\n');

  const ov = createServer({ project: dir, port: 0, token: 'test-token-ds' });
  await new Promise((resolve) => ov.server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${ov.server.address().port}`;
    const sess = await fetch(`${base}/api/session`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token-ds' },
    });
    const cookie = sess.headers.get('set-cookie').split(';')[0];

    const snap = sanitizeDesignSnapshot({
      route: '/orders',
      blocks: [
        {
          dsId: 'ds_cal_1',
          kind: 'calendar',
          name: 'OrderCalendar',
          symbol: 'OrderCalendar',
          styleTags: ['Tailwind'],
          tagSeq: ['section', 'header', 'div', 'button', 'button'],
          classTokens: ['grid', 'grid-cols-7', 'rounded-xl'],
          html: '<div><span>2026년 12월</span><button>12</button></div>',
          rect: { w: 280, h: 240 },
        },
      ],
    });
    const postRes = await fetch(`${base}/api/design-snapshots`, {
      method: 'POST',
      headers: { Cookie: cookie, 'content-type': 'application/json' },
      body: JSON.stringify(snap),
    });
    assert.equal(postRes.status, 200);

    const dsRes = await fetch(`${base}/api/design-sources`, { headers: { Cookie: cookie } });
    assert.equal(dsRes.status, 200);
    const data = await dsRes.json();
    assert.equal(data.summary.liveCaptured, 1);
    assert.ok(data.items.some((i) => i.name === 'OrderCalendar' && i.liveCaptured === true));
  } finally {
    await ov.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('design-scanner prioritizes src ahead of heavy data dirs and skips backup dirs', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-design-pri-'));
  try {
    await fs.mkdir(path.join(dir, 'aaa_assets'), { recursive: true });
    await fs.mkdir(path.join(dir, 'src/components'), { recursive: true });
    await fs.mkdir(path.join(dir, 'src.bak-2026/components'), { recursive: true });

    await fs.writeFile(path.join(dir, 'aaa_assets/readme.txt'), 'not code');
    await fs.writeFile(
      path.join(dir, 'src/components/HeroCard.tsx'),
      `export function HeroCard({ title }: any) {
        return <section className="rounded-xl border p-4"><h2>{title}</h2><p>live</p><span>ok</span></section>;
      }\n`
    );
    await fs.writeFile(
      path.join(dir, 'src.bak-2026/components/HeroCard.tsx'),
      `export function HeroCard({ title }: any) {
        return <section className="rounded-xl border p-4"><h2>{title}</h2><p>live</p><span>ok</span></section>;
      }\n`
    );

    const res = await scanDesignSources(dir, []);
    assert.equal(res.summary.total, 1);
    assert.equal(res.summary.duplicates, 0);
    assert.equal(res.items[0].file, 'src/components/HeroCard.tsx');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('live captures without a source location match static components by name (React 19 / Server Components)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-design-name-'));
  try {
    await fs.mkdir(path.join(dir, 'src/components/a'), { recursive: true });
    await fs.mkdir(path.join(dir, 'src/components/b'), { recursive: true });
    const card = (name) => `export function ${name}({ title }: any) {
        return <article className="rounded-xl border p-4"><h2>{title}</h2><p>body</p><span>ok</span></article>;
      }\n`;
    await fs.writeFile(path.join(dir, 'src/components/PromoCard.tsx'), card('PromoCard'));
    // The same name in two files, used on no known page: a name alone cannot tell them apart.
    await fs.writeFile(path.join(dir, 'src/components/a/InfoCard.tsx'), card('InfoCard'));
    await fs.writeFile(path.join(dir, 'src/components/b/InfoCard.tsx'), card('InfoCard'));

    const block = (symbol) => ({ kind: 'card', name: symbol, symbol, file: null, html: `<article>${symbol}</article>`, tagSeq: ['article', 'h2', 'p'] });
    const res = await scanDesignSources(dir, [{ route: '/', blocks: [block('PromoCard'), block('InfoCard')] }]);

    assert.ok(res.componentNames.includes('PromoCard'));
    const promo = res.items.filter((i) => i.symbol === 'PromoCard');
    assert.equal(promo.length, 1);
    assert.equal(promo[0].file, 'src/components/PromoCard.tsx');
    assert.equal(promo[0].liveCaptured, true);
    assert.match(promo[0].previewHtml, /PromoCard/);
    assert.deepEqual(promo[0].pages, ['/']);

    const info = res.items.filter((i) => i.symbol === 'InfoCard');
    assert.equal(info.filter((i) => i.source === 'static' && i.liveCaptured).length, 0);
    assert.equal(info.filter((i) => i.source !== 'static').length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
