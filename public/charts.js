'use strict';
// Charts tab: plain SVG drawn from /api/charts. Uses getJson, fmtHash, fmtInt and fmtDifficulty from app.js.
(function () {
  const NS = 'http://www.w3.org/2000/svg';
  const SURFACE = '#122032';
  const COLOR = '#e8b84a';
  const KINDS = [['normal', '#e8b84a'], ['cheetah', '#8fd14f'], ['spike', '#ff7b72']];
  const HEIGHT = 180;
  const PAD = { top: 14, right: 10, bottom: 26, left: 70 };
  const RANGE_KEY = 'cheetahcoin-charts-range';

  const $ = (id) => document.getElementById(id);
  const panel = $('tab-charts');
  if (!panel) return;
  let range = '24h';
  try { range = localStorage.getItem(RANGE_KEY) || range; } catch { /* no storage */ }
  let data = null;
  let timer = null;

  function svgEl(tag, attrs = {}, parent) {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    if (parent) parent.append(e);
    return e;
  }

  function fmtCompact(n) {
    if (n == null) return '–';
    if (n === 0) return '0';
    const units = ['', 'k', 'M', 'G', 'T', 'P'];
    let i = 0;
    while (Math.abs(n) >= 1000 && i < units.length - 1) { n /= 1000; i++; }
    return `${Number(n.toPrecision(3))}${units[i]}`;
  }

  // 0 and up to four steps of 1, 2, 2.5 or 5 times a power of ten
  function niceTicks(max) {
    if (!(max > 0)) max = 1;
    const raw = max / 4;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].find((s) => s * mag >= raw) * mag;
    const ticks = [];
    for (let v = 0; v <= max + step * 1e-9; v += step) ticks.push(v);
    if (ticks[ticks.length - 1] < max) ticks.push(ticks.length * step);
    return ticks;
  }

  const pad2 = (n) => String(n).padStart(2, '0');
  const clock = (t) => { const d = new Date(t * 1000); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
  const weekday = (t) => new Date(t * 1000).toLocaleDateString(undefined, { weekday: 'short' });
  function bucketLabel(t) {
    const span = `${clock(t)}–${clock(t + data.bucket)}`;
    return data.range === '24h' ? span : `${weekday(t)} ${span}`;
  }

  // Frame shared by every chart: axes, gridlines, time ticks, and the hover and keyboard layer
  function frame(fig, max, fmtTick, label) {
    fig.replaceChildren();
    const w = Math.max(240, Math.round(fig.clientWidth));
    const n = data.buckets.length;
    const plot = { x: PAD.left, y: PAD.top, w: w - PAD.left - PAD.right, h: HEIGHT - PAD.top - PAD.bottom };
    const ticks = niceTicks(max);
    const top = ticks[ticks.length - 1];
    const sx = (i) => plot.x + (i + 0.5) * (plot.w / n);
    const sy = (v) => plot.y + plot.h - (v / top) * plot.h;
    const svg = svgEl('svg', { width: w, height: HEIGHT, viewBox: `0 0 ${w} ${HEIGHT}`, role: 'img', 'aria-label': label, tabindex: 0 }, fig);
    for (const v of ticks) {
      svgEl('line', { class: 'grid', x1: plot.x, x2: plot.x + plot.w, y1: sy(v), y2: sy(v) }, svg);
      svgEl('text', { class: 'tick', x: plot.x - 8, y: sy(v) + 4, 'text-anchor': 'end' }, svg).textContent = fmtTick(v);
    }
    // Every 6 hours on the 24 hour view, each midnight on the 7 day view, in local time
    const start = data.buckets[0].t;
    const end = start + n * data.bucket;
    const d = new Date(start * 1000);
    d.setMinutes(0, 0, 0);
    if (data.range === '24h') d.setHours(Math.ceil((d.getHours() + (d.getTime() < start * 1000 ? 1 : 0)) / 6) * 6);
    else { d.setHours(0); d.setDate(d.getDate() + 1); }
    for (; d.getTime() / 1000 < end; data.range === '24h' ? d.setHours(d.getHours() + 6) : d.setDate(d.getDate() + 1)) {
      const t = d.getTime() / 1000;
      if (t < start) continue;
      const x = plot.x + ((t - start) / (end - start)) * plot.w;
      svgEl('line', { class: 'axis', x1: x, x2: x, y1: plot.y + plot.h, y2: plot.y + plot.h + 4 }, svg);
      svgEl('text', { class: 'tick', x, y: HEIGHT - 6, 'text-anchor': 'middle' }, svg)
        .textContent = data.range === '24h' ? clock(t) : weekday(t);
    }
    svgEl('line', { class: 'axis', x1: plot.x, x2: plot.x + plot.w, y1: plot.y + plot.h, y2: plot.y + plot.h }, svg);
    return { svg, plot, sx, sy, n, w, top };
  }

  function hover(fig, f, rows, onIndex) {
    const tip = document.createElement('div');
    tip.className = 'chart-tip';
    tip.hidden = true;
    fig.append(tip);
    const cross = svgEl('line', { class: 'cross', y1: f.plot.y, y2: f.plot.y + f.plot.h, visibility: 'hidden' }, f.svg);
    let at = null;
    function show(i) {
      at = i;
      const x = f.sx(i);
      cross.setAttribute('x1', x);
      cross.setAttribute('x2', x);
      cross.setAttribute('visibility', 'visible');
      onIndex(i);
      const head = document.createElement('p');
      head.className = 'tip-head';
      head.textContent = bucketLabel(data.buckets[i].t);
      tip.replaceChildren(head, ...rows(i).map(([color, value, name]) => {
        const p = document.createElement('p');
        const key = document.createElement('span');
        key.className = 'tip-key';
        key.style.background = color;
        const strong = document.createElement('strong');
        strong.textContent = value;
        p.append(key, strong, ` ${name}`);
        return p;
      }));
      tip.hidden = false;
      const left = x + 12 + tip.offsetWidth > f.w ? x - 12 - tip.offsetWidth : x + 12;
      tip.style.left = `${Math.max(0, left)}px`;
      tip.style.top = `${f.plot.y}px`;
    }
    function hide() { at = null; cross.setAttribute('visibility', 'hidden'); tip.hidden = true; onIndex(null); }
    const index = (e) => {
      const r = f.svg.getBoundingClientRect();
      return Math.max(0, Math.min(f.n - 1, Math.floor((e.clientX - r.left - f.plot.x) / (f.plot.w / f.n))));
    };
    f.svg.addEventListener('pointermove', (e) => show(index(e)));
    f.svg.addEventListener('pointerleave', hide);
    f.svg.addEventListener('focus', () => show(at ?? f.n - 1));
    f.svg.addEventListener('blur', hide);
    f.svg.addEventListener('keydown', (e) => {
      const step = { ArrowLeft: -1, ArrowRight: 1, Home: -f.n, End: f.n }[e.key];
      if (step == null) return;
      e.preventDefault();
      show(Math.max(0, Math.min(f.n - 1, (at ?? f.n - 1) + step)));
    });
  }

  // One series: a 2px line over a faint wash, broken where a bucket has no value
  function lineChart(fig, values, color, fmt, label) {
    const max = Math.max(0, ...values.filter((v) => v != null));
    const f = frame(fig, max, fmt, label);
    const runs = [];
    values.forEach((v, i) => {
      if (v == null) return;
      if (i === 0 || values[i - 1] == null) runs.push([]);
      runs[runs.length - 1].push([f.sx(i), f.sy(v)]);
    });
    const base = f.plot.y + f.plot.h;
    for (const run of runs) {
      const pts = run.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' L');
      svgEl('path', { d: `M${run[0][0]},${base} L${pts} L${run[run.length - 1][0]},${base} Z`, fill: color, 'fill-opacity': 0.1 }, f.svg);
      svgEl('path', { d: `M${pts}`, fill: 'none', stroke: color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, f.svg);
    }
    const dot = svgEl('circle', { r: 4, fill: color, stroke: SURFACE, 'stroke-width': 2, visibility: 'hidden' }, f.svg);
    hover(fig, f, (i) => [[color, values[i] == null ? 'no normal blocks' : fmt(values[i]), '']], (i) => {
      if (i == null || values[i] == null) { dot.setAttribute('visibility', 'hidden'); return; }
      dot.setAttribute('cx', f.sx(i));
      dot.setAttribute('cy', f.sy(values[i]));
      dot.setAttribute('visibility', 'visible');
    });
  }

  // Columns stacked from the baseline, 2px apart, rounded only at the top. After a cheetah
  // block resets the difficulty, a period can hold thousands of blocks; the scale is cut at
  // what ordinary periods need, and a taller column is cut there too, broken and labelled.
  // A kind with any block keeps at least 3px, so a single spike block shows.
  function columnChart(fig, series, fmt, label, target) {
    const totals = data.buckets.map((_, i) => series.reduce((s, x) => s + x.values[i], 0));
    const most = Math.max(target || 0, ...totals);
    const sorted = totals.filter((t) => t > 0).sort((a, b) => a - b);
    const p90 = sorted.length ? sorted[Math.floor(sorted.length * 0.9)] : 0;
    const cap = Math.min(most, Math.max((target || 0) * 2, p90 * 1.5, 1));
    const f = frame(fig, cap, fmt, label);
    const slot = f.plot.w / f.n;
    const bw = Math.max(1, Math.min(24, slot - 2));
    const base = f.plot.y + f.plot.h;
    const cols = [];
    for (let i = 0; i < f.n; i++) {
      const g = svgEl('g', { class: 'col' }, f.svg);
      cols.push(g);
      const x = f.sx(i) - bw / 2;
      const parts = series.filter((s) => s.values[i] > 0);
      let below = base;
      let sum = 0;
      parts.forEach((s, k) => {
        sum += s.values[i];
        const gap = k ? 2 : 0;
        let y = Math.max(f.plot.y, f.sy(Math.min(sum, f.top)));
        if (below - gap - y < 3) y = below - gap - 3;
        const h = below - gap - y;
        if (h <= 0) return;
        const r = k === parts.length - 1 ? Math.min(4, bw / 2, h) : 0;
        svgEl('path', { d: `M${x},${y + h} V${y + r} Q${x},${y} ${x + r},${y} H${x + bw - r} Q${x + bw},${y} ${x + bw},${y + r} V${y + h} Z`, fill: s.color }, g);
        below = y;
      });
      if (totals[i] > f.top) {
        // A break across the cut column
        const by = f.plot.y + 6;
        svgEl('path', { d: `M${x - 1},${by + 3} L${x + bw + 1},${by - 1} M${x - 1},${by + 7} L${x + bw + 1},${by + 3}`, stroke: SURFACE, 'stroke-width': 2, fill: 'none' }, g);
      }
    }
    // The real total above the tallest cut column of each run of them; neighbours' labels
    // would overlap, and the hover gives each one
    for (let i = 0; i < f.n; i++) {
      if (!(totals[i] > f.top) || totals[i - 1] > f.top) continue;
      let j = i;
      let best = i;
      while (j < f.n && totals[j] > f.top) { if (totals[j] > totals[best]) best = j; j++; }
      svgEl('text', { class: 'tick', x: f.sx(best), y: f.plot.y - 3, 'text-anchor': 'middle' }, cols[best]).textContent = fmtCompact(totals[best]);
    }
    if (target) {
      const ty = f.sy(target);
      svgEl('line', { class: 'target', x1: f.plot.x, x2: f.plot.x + f.plot.w, y1: ty, y2: ty }, f.svg);
      svgEl('text', { class: 'tick', x: f.plot.x + f.plot.w, y: ty - 5, 'text-anchor': 'end' }, f.svg).textContent = `Target ${fmt(target)}`;
    }
    hover(fig, f, (i) => {
      const rows = series.map((s) => [s.color, fmt(s.values[i]), s.name]);
      return series.length > 1 ? [...rows, ['transparent', fmt(totals[i]), 'in all']] : rows;
    }, (i) => cols.forEach((g, k) => g.classList.toggle('dim', i != null && k !== i)));
  }

  function render() {
    if (!data || panel.hidden) return;
    // Charts drawn at the old width would hold the layout open while the others measure
    panel.querySelectorAll('.chart').forEach((c) => c.replaceChildren());
    const b = data.buckets;
    const spanHours = (b.length * data.bucket) / 3600;
    const m = data.mix;
    const blocks = m.normal + m.cheetah + m.spike;
    // The average leaves out difficulty resets: thousands of near-free blocks within hours
    // would make it say nothing about ordinary mining
    const reset = m.reset || 0;
    const others = blocks - reset;
    const avg = others ? (spanHours * 3600 - (m.resetSeconds || 0)) / others : 0;
    const every = `one every ${Math.floor(avg / 60)} min ${Math.round(avg % 60)} s`;
    $('charts-summary').textContent = `${fmtInt(blocks)} blocks`
      + (others ? `, ${every} on average${reset ? ' outside difficulty resets' : ''}` : '')
      + ` · ${fmtInt(m.normal)} normal${reset ? ` (${fmtInt(reset)} in difficulty resets)` : ''}, ${fmtInt(m.cheetah)} cheetah, ${fmtInt(m.spike)} spike`
      + (m.normal ? ` · estimated hashrate ${fmtHash(m.hashrate)}` : '');
    const hash = b.map((x) => x.hashrate);
    lineChart($('chart-hash'), hash, COLOR, fmtHash, 'Estimated hashrate, from normal blocks');
    // Normal blocks only; a period without one has no value rather than a zero
    lineChart($('chart-diff'), b.map((x) => x.difficulty), COLOR, (v) => (v === 0 ? '0' : v < 1000 ? fmtDifficulty(v) : fmtCompact(v)), 'Normal difficulty');
    const last = [...hash].reverse().find((v) => v > 0);
    $('latest-hash').textContent = last ? `latest ${fmtHash(last)}` : '';
    // The target is one block every two minutes, of any kind
    columnChart($('chart-blocks'), KINDS.map(([kind, color]) => ({ name: kind, color, values: b.map((x) => x[kind]) })),
      fmtInt, 'Blocks found per period, by kind', data.bucket / data.targetSpacing);
    $('chart-period').textContent = data.range === '24h' ? 'per half hour' : 'per two hours';
    renderTable();
  }

  function renderTable() {
    const rows = data.buckets.slice().reverse().map((x) => {
      const tr = document.createElement('tr');
      const cells = [bucketLabel(x.t), fmtInt(x.normal), fmtInt(x.cheetah), fmtInt(x.spike), fmtHash(x.hashrate),
        x.difficulty == null ? '–' : fmtDifficulty(x.difficulty)];
      cells.forEach((text, i) => {
        const td = document.createElement('td');
        td.textContent = text;
        if (i) td.className = 'num';
        tr.append(td);
      });
      return tr;
    });
    $('chart-rows').replaceChildren(...rows);
  }

  async function load() {
    clearTimeout(timer);
    if (panel.hidden) return;
    const status = $('charts-status');
    let r;
    try { r = await getJson(`api/charts?range=${range}`); } catch { r = { state: 'error' }; }
    $('charts-body').classList.toggle('stale', r.state !== 'running' && !!data);
    if (r.state === 'running') {
      data = r;
      status.textContent = '';
      $('charts-body').hidden = false;
      render();
    } else if (r.state === 'loading') {
      status.textContent = `Reading the last ${range === '24h' ? '24 hours' : '7 days'} of blocks… ${Math.round(r.progress * 100)}%`;
      timer = setTimeout(load, 3000);
      return;
    } else if (r.state === 'syncing') {
      status.textContent = 'Charts appear once the node has synchronised.';
    } else {
      status.textContent = 'The charts cannot be loaded right now.';
    }
    timer = setTimeout(load, 60000);
  }

  for (const btn of document.querySelectorAll('[data-range]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.range === range));
    btn.addEventListener('click', () => {
      range = btn.dataset.range;
      try { localStorage.setItem(RANGE_KEY, range); } catch { /* no storage */ }
      document.querySelectorAll('[data-range]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
      load();
    });
  }
  $('charts-table-toggle').addEventListener('click', (e) => {
    const t = $('charts-table');
    t.hidden = !t.hidden;
    e.currentTarget.textContent = t.hidden ? 'Show as table' : 'Hide table';
  });
  document.querySelector('.tabs [data-tab="charts"]').addEventListener('click', load);
  let pending = false;
  window.addEventListener('resize', () => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => { pending = false; render(); });
  });

  // Called by app.js when a new block arrives
  window.nodeCharts = { block() { if (!panel.hidden) load(); } };
})();
