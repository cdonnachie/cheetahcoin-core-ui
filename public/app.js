'use strict';

const $ = (id) => document.getElementById(id);
const STATUS_MS = 5000;
const BLOCKS_MS = 15000;
const MINING_MS = 30000;
const WALLET_MS = 15000;
const NETWORK_NAMES = { main: '', test: 'Testnet', regtest: 'Regtest' };
const KIND_NAMES = { normal: 'Normal', cheetah: 'Cheetah', spike: 'Spike' };

const fmtInt = (n) => (n == null ? '–' : Number(n).toLocaleString('en-US'));

function fmtUnits(n, units, step) {
  if (n == null || !isFinite(n)) return '–';
  let i = 0;
  while (Math.abs(n) >= step && i < units.length - 1) { n /= step; i++; }
  return `${n.toFixed(i === 0 ? 0 : n < 10 ? 2 : n < 100 ? 1 : 0)} ${units[i]}`;
}
const fmtBytes = (n) => fmtUnits(n, ['B', 'kB', 'MB', 'GB', 'TB'], 1000);
const fmtHash = (n) => fmtUnits(n, ['H/s', 'kH/s', 'MH/s', 'GH/s', 'TH/s', 'PH/s', 'EH/s'], 1000);

// Amounts carry up to eight decimals; trailing zeros are noise.
function fmtQuantity(n) {
  if (n == null || !isFinite(n)) return '–';
  const whole = Math.trunc(Math.abs(n));
  const text = Number(n).toFixed(8).replace(/\.?0+$/, '');
  const [intPart, frac] = text.split('.');
  const grouped = Number(intPart).toLocaleString('en-US');
  return frac ? `${grouped}.${frac}` : (whole === 0 && n !== 0 ? text : grouped);
}

function fmtDifficulty(n) {
  if (n == null) return '–';
  if (n >= 1000) return fmtInt(Math.round(n));
  if (n < 0.001) return Number(n).toExponential(3);
  return String(Number(n.toPrecision(5)));
}

function fmtDuration(s) {
  if (s == null) return '–';
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m`;
}

function fmtAgo(unix) {
  const s = Math.max(0, Math.round(Date.now() / 1000 - unix));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

function setPill(kind, text) {
  const pill = $('pill');
  pill.className = `pill pill-${kind}`;
  pill.textContent = text;
}

// Top line of the globe card
function setState(kind, word, extra = '') {
  $('state-dot').className = `dot ${kind}`;
  $('state-word').textContent = word;
  $('state-for').textContent = extra;
}

function setBar(fraction) {
  const fill = $('bar-fill');
  if (fraction == null) { fill.classList.add('indeterminate'); fill.style.width = ''; return; }
  fill.classList.remove('indeterminate');
  fill.style.width = `${Math.min(100, Math.max(0, fraction * 100))}%`;
}

async function getJson(path) {
  const res = await fetch(path, { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function row(cells) {
  const tr = document.createElement('tr');
  for (const [text, cls] of cells) {
    const td = document.createElement('td');
    td.textContent = text;
    if (cls) td.className = cls;
    tr.append(td);
  }
  return tr;
}

function placeholder(tbody, span, text) {
  const tr = document.createElement('tr');
  const td = document.createElement('td');
  td.colSpan = span;
  td.className = 'muted';
  td.textContent = text;
  tr.append(td);
  tbody.replaceChildren(tr);
}

// While the node starts, RPC returns its start-up message; a trailing "N%" drives the bar
function showStarting(message) {
  setPill('wait', 'Starting');
  setState('', 'Starting');
  const m = /(\d+)%\s*$/.exec(message || '');
  $('sync-word').textContent = 'Starting';
  $('sync-pct').textContent = m ? `${m[1]}%` : '';
  setBar(m ? Number(m[1]) / 100 : null);
  $('sync-note').textContent = lastUpdate
    ? `${message || 'The node is starting.'} The figures below are from ${timeOf(lastUpdate)}.`
    : (message || 'The node is starting.');
}

function showError(message) {
  setPill('bad', 'Error');
  setState('bad', 'Error');
  $('sync-note').textContent = message;
  setBar(0);
}

// A node that is busy verifying blocks stops answering for a while. It is neither starting nor
// broken, and the figures already on the page are no longer current. Saying when they are from,
// and dimming them, is the difference between a stale dashboard and a dishonest one.
function showBusy(message, tip) {
  if (!lastUpdate) return showStarting(tip ? `${message} It has reached block ${fmtInt(tip.height)}.` : message);
  document.body.classList.add('stale');
  // A syncing node holds its main lock for long stretches; that is the sync, not a fault
  if (lastChain && !lastChain.synced) {
    setPill('sync', 'Synchronising');
    setState('sync', 'Verifying blocks');
    showSyncHeight(tip ? tip.height : lastChain.blocks);
    return;
  }
  setPill('wait', 'Busy');
  setState('', 'Busy');
  $('sync-note').textContent = `${message} The figures below are from ${timeOf(lastUpdate)}.`;
}

// While syncing: the height from the latest block event or busy answer, against the headers
// from the last full reading
function showSyncHeight(height) {
  if (!lastChain || height == null) return;
  const headers = Math.max(lastChain.headers, height);
  $('sync-note').textContent = document.body.classList.contains('stale')
    ? `Block ${fmtInt(height)} of ${fmtInt(headers)} · the node is busy verifying blocks, so the other figures are from ${timeOf(lastUpdate)}.`
    : `Block ${fmtInt(height)} of ${fmtInt(headers)}${lastChain.from ? ` · verifying blocks from ${lastChain.from}` : ''}`;
}
let lastChain = null;

function renderStatus(s) {
  const { chain, node, mempool } = s;
  // initialblockdownload is not reported by this release; fall back to the heights
  const synced = chain.ibd === null ? chain.headers > 0 && chain.blocks >= chain.headers : !chain.ibd && chain.blocks >= chain.headers - 1;
  lastChain = { synced, blocks: chain.blocks, headers: chain.headers, from: chain.tipTime ? new Date(chain.tipTime * 1000).toLocaleDateString() : null };
  const net = NETWORK_NAMES[chain.network] ?? chain.network;

  $('version').textContent = `${(node.version || '').replace(/^\/|\/$/g, '').replace(':', ' ')}`;
  $('network').hidden = !net;
  $('network').textContent = net;

  if (!node.active) setPill('bad', 'Network off');
  else if (node.connections === 0) setPill('wait', 'No peers');
  else if (synced) setPill('ok', 'Synchronised');
  else setPill('sync', 'Synchronising');

  if (!node.active) setState('bad', 'Network off');
  else setState(synced ? 'ok' : 'sync', 'Running');

  const pct = synced ? 100 : (chain.progress || 0) * 100;
  $('sync-word').textContent = synced ? 'Synchronised' : 'Synchronising';
  $('sync-pct').textContent = synced ? '100%' : `${pct >= 99.99 ? 99.99 : pct.toFixed(2)}%`;
  setBar(synced ? 1 : chain.progress);
  $('sync-note').textContent = !chain.tipTime ? `Block ${fmtInt(chain.blocks)} of ${fmtInt(chain.headers)}`
    : synced
      ? `Block ${fmtInt(chain.blocks)} · latest block ${fmtAgo(chain.tipTime)}`
      : `Block ${fmtInt(chain.blocks)} of ${fmtInt(chain.headers)} · verifying blocks from ${new Date(chain.tipTime * 1000).toLocaleDateString()}`;

  const placed = s.peers.filter((p) => p.place).map((p) => ({ ...p.place, inbound: p.inbound }));
  if (window.nodeGlobe) window.nodeGlobe.update(node.home, placed);
  const off = s.peers.length - placed.length;
  $('globe-note').textContent = !s.peers.length ? ''
    : `${placed.length} of ${s.peers.length} peers on the map${off ? ` · ${off} not located (Tor or private)` : ''}`;

  $('peers').textContent = fmtInt(node.connections);
  $('peers-split').textContent = `${fmtInt(node.inbound)} in · ${fmtInt(node.outbound)} out`;
  $('mempool').textContent = `${fmtInt(mempool.txs)} tx`;
  $('mempool-size').textContent = mempool.maxUsage
    ? `${fmtBytes(mempool.usage)} of ${fmtBytes(mempool.maxUsage)} used`
    : `${fmtBytes(mempool.usage)} used`;
  $('tip-age').textContent = chain.tipTime ? fmtAgo(chain.tipTime) : '–';
  $('tip-age').dataset.time = chain.tipTime ? String(chain.tipTime) : '';
  $('tip-note').textContent = [chain.tipKind ? `${KIND_NAMES[chain.tipKind]} block` : '', chain.pruned ? 'Pruned' : 'Full chain']
    .filter(Boolean).join(' · ');
  $('traffic-in').textContent = `↓ ${fmtBytes(node.bytesRecv)}`;
  $('traffic').textContent = `↑ ${fmtBytes(node.bytesSent)} sent since the node started`;

  const warnings = $('warnings');
  warnings.replaceChildren(...s.warnings.map((w) => {
    const div = document.createElement('div');
    div.className = 'card warning small';
    div.textContent = w;
    return div;
  }));

  const rows = s.peers
    .slice()
    .sort((a, b) => Number(a.inbound) - Number(b.inbound) || a.since - b.since)
    .map((p) => row([
      [p.addr, 'mono'],
      [p.network],
      [p.inbound ? 'Inbound' : 'Outbound'],
      [(p.version || '').replace(/^\/|\/$/g, '')],
      [p.height >= 0 ? fmtInt(p.height) : '–', 'num mono'],
      [p.ping == null ? '–' : `${Math.round(p.ping * 1000)} ms`, 'num'],
      [fmtDuration(Date.now() / 1000 - p.since), 'num'],
    ]));
  if (rows.length) $('peer-rows').replaceChildren(...rows);
  else placeholder($('peer-rows'), 7, 'No peers yet.');

  localAddresses = node.localAddresses;
  renderP2p();
}

function kindSwatch(kind) {
  const k = document.createElement('span');
  k.className = `kind kind-${kind}`;
  return k;
}

function renderBlocks(blocks) {
  $('blocks').replaceChildren(...blocks.map((b) => {
    const li = document.createElement('li');
    const h = document.createElement('span');
    h.className = 'h mono';
    h.textContent = fmtInt(b.height);
    const hash = document.createElement('span');
    hash.className = 'hash mono small';
    hash.textContent = b.hash;
    hash.title = b.hash;
    const when = document.createElement('span');
    when.className = 'when small';
    when.title = `Difficulty ${fmtDifficulty(b.difficulty)}`;
    if (b.kind) when.append(kindSwatch(b.kind), `${KIND_NAMES[b.kind]} · `);
    // The list is only redrawn on a new block, so the age keeps itself current (tickAges)
    const ago = document.createElement('span');
    ago.className = 'ago';
    ago.dataset.time = String(b.time);
    ago.textContent = fmtAgo(b.time);
    when.append(ago);
    li.append(h, hash, when);
    if (b.hash === newHash) li.className = 'new';
    return li;
  }));
  newHash = null; // highlight once, not again on the next poll
}

// Normal difficulty works from the latest blocks; the mix and estimate need the chart history,
// which is read only once the node has synchronised
function renderMining(m) {
  if (!m || m.state !== 'running') return;
  const n = m.normal || {};
  $('difficulty').textContent = fmtDifficulty(n.difficulty);
  $('difficulty-note').textContent = n.height == null
    ? 'No normal block among the latest 200.'
    : `From block ${fmtInt(n.height)}, the latest normal one${n.time ? `, ${fmtAgo(n.time)}` : ''}.`;
  const w = m.windows;
  for (const range of ['24h', '7d']) {
    for (const kind of ['normal', 'cheetah', 'spike']) {
      $(`mix-${range}-${kind}`).textContent = w ? fmtInt(w[range][kind]) : '–';
    }
  }
  $('hashrate').textContent = w
    ? (w['24h'].normal ? fmtHash(w['24h'].hashrate) : 'no normal blocks')
    : m.windowsState === 'syncing' ? 'once synchronised' : 'reading blocks…';
}

function renderWallet(w) {
  // A node starting, busy or failing says nothing about the wallet: keep what is shown
  if (!w || w.state) return;
  if (window.walletPanel) window.walletPanel.update(w);
  if (!w.enabled) {
    $('chta-balance').textContent = 'No wallet';
    placeholder($('address-rows'), 4, 'This node runs without a wallet.');
    return;
  }
  const addresses = w.addresses || [];
  if (addresses.length) {
    $('address-rows').replaceChildren(...addresses.map((a) => {
      const tr = row([[a.address, 'mono'], [fmtQuantity(a.chta), 'num mono'], [a.maturing ? fmtQuantity(a.maturing) : '', 'num mono']]);
      const td = document.createElement('td');
      td.className = 'num';
      const btn = document.createElement('button');
      btn.className = 'copy';
      btn.textContent = 'QR';
      btn.setAttribute('aria-label', `Show the QR code of ${a.address}`);
      btn.addEventListener('click', () => window.walletPanel && window.walletPanel.showAddress(a.address));
      const key = document.createElement('button');
      key.className = 'copy';
      key.textContent = 'Key';
      key.setAttribute('aria-label', `Show the private key of ${a.address}`);
      key.addEventListener('click', () => window.walletPanel && window.walletPanel.exportKey(a.address));
      td.append(btn, ' ', key);
      tr.append(td);
      return tr;
    }));
  } else {
    placeholder($('address-rows'), 4, 'No address given out yet. New address makes one.');
  }
  const showAmount = (id, value) => {
    const on = value != null && value > 0;
    $(id).hidden = !on;
    $(`${id}-label`).hidden = !on;
    $(id).textContent = on ? `${fmtQuantity(value)} CHTA` : '';
    return on;
  };
  $('maturing-note').hidden = !showAmount('chta-maturing', w.maturing);
  showAmount('chta-unconfirmed', w.unconfirmed);
  $('address-count').textContent = addresses.length ? fmtInt(w.addressesTotal) : '';
  const addrNote = $('address-note');
  addrNote.hidden = w.addressesTotal <= addresses.length;
  addrNote.textContent = addrNote.hidden ? '' : `Showing the ${addresses.length} that hold the most, of ${fmtInt(w.addressesTotal)}.`;
  $('chta-balance').textContent = w.chta == null ? (w.chtaError || 'unreadable') : `${fmtQuantity(w.chta)} CHTA`;
}

let lastUpdate = 0;
const timeOf = (ms) => new Date(ms).toLocaleTimeString();

async function pollStatus() {
  let current = false;
  try {
    const s = await getJson('api/status');
    current = s.state === 'running';
    if (current) { renderStatus(s); lastUpdate = Date.now(); }
    else if (s.state === 'busy') {
      // A page opened while the node is busy starts from the server's last reading
      if (!lastUpdate && s.last) { renderStatus(s.last); lastUpdate = s.lastAt; }
      showBusy(s.message, s.tip);
    }
    else if (s.state === 'starting') showStarting(s.message);
    else showError(s.message);
  } catch {
    setPill('bad', 'Offline');
    $('sync-note').textContent = 'The dashboard cannot reach its server.';
  }
  // Everything outside the hero was drawn from the last good reading. If that is not this one,
  // it is out of date and must not be shown as though it were live.
  document.body.classList.toggle('stale', !current && lastUpdate > 0);
  // The time of the last reading that worked, not of the last attempt
  showUpdated();
}

function showUpdated() {
  const when = lastUpdate ? `Updated ${timeOf(lastUpdate)}` : 'Not updated yet';
  $('updated').textContent = live ? `Live · ${when}` : when;
  $('updated').classList.toggle('live', live);
}

// Live updates: the server sends an event when it sees a new tip
let live = false;
let newHash = null;
function connectEvents() {
  if (!window.EventSource) return;
  const es = new EventSource('api/events');
  es.onopen = () => { live = true; showUpdated(); };
  es.onerror = () => { live = false; showUpdated(); }; // EventSource reconnects by itself
  es.addEventListener('block', (e) => {
    let data = null;
    try { data = JSON.parse(e.data); } catch { /* an event without a body still means a block */ }
    // Syncing, each full reading competes with the sync for the node's main lock: move the
    // count, and leave the rest to the regular poll
    if (lastChain && !lastChain.synced) {
      if (data) showSyncHeight(data.height);
      return;
    }
    newHash = data ? data.hash : null;
    pollStatus();
    pollBlocks();
    pollMining();
    if (window.nodeGlobe) window.nodeGlobe.block();
    if (window.nodeCharts) window.nodeCharts.block();
  });
}

async function poll(path, render) {
  try {
    render(await getJson(path));
  } catch { /* the status poll reports the outage */ }
}

const pollBlocks = () => poll('api/blocks', (b) => { if (Array.isArray(b)) renderBlocks(b); });
const pollMining = () => poll('api/mining', renderMining);
const pollWallet = () => poll('api/wallet', renderWallet);

// Connect tab
let connect = null;
let localAddresses = [];
function renderP2p() {
  if (!connect) return;
  const host = localAddresses.length ? localAddresses[0].replace(/:\d+$/, '') : location.hostname;
  $('p2p-addr').textContent = `${host.includes(':') ? `[${host}]` : host}:${connect.p2pPort}`;
}
// Values the page masks on screen. Copy takes the real one, not the dots.
const secrets = {};
const MASK = '•'.repeat(8);
let revealed = false;

async function loadConnect() {
  try {
    connect = await getJson('api/connect');
  } catch { return; }
  $('rpc-host').textContent = connect.rpcHost;
  $('rpc-port').textContent = connect.rpcPort;
  $('rpc-user').textContent = connect.rpcUser;
  secrets['rpc-pass'] = connect.rpcPass || '';
  $('rpc-pass').textContent = revealed ? secrets['rpc-pass'] : MASK;
  renderP2p();
}

$('reveal').addEventListener('click', () => {
  revealed = !revealed;
  $('rpc-pass').textContent = revealed ? (secrets['rpc-pass'] || '') : MASK;
  $('reveal').textContent = revealed ? 'Hide' : 'Show';
});

// navigator.clipboard needs HTTPS or localhost; an Umbrel page is plain http://umbrel.local,
// so fall back to copying from a selected, off-screen text field
async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(text); return true; } catch {}
  }
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0';
  document.body.appendChild(field);
  field.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch {}
  field.remove();
  return ok;
}

document.querySelectorAll('.copy[data-copy]').forEach((btn) => btn.addEventListener('click', async () => {
  const key = btn.dataset.copy;
  const text = key in secrets ? secrets[key] : $(key).textContent;
  btn.textContent = (await copyText(text)) ? 'Copied' : 'Copy failed';
  setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
}));

document.querySelectorAll('.tabs button').forEach((btn) => btn.addEventListener('click', () => {
  document.querySelectorAll('.tabs button').forEach((b) => {
    const on = b === btn;
    b.setAttribute('aria-selected', String(on));
    $(`tab-${b.dataset.tab}`).hidden = !on;
  });
}));

pollStatus();
pollBlocks();
pollMining();
pollWallet();
loadConnect();
connectEvents();
setInterval(pollStatus, STATUS_MS);
// Without live updates the list is polled; with them this only catches up after a reconnect
setInterval(() => { if (!live) pollBlocks(); }, BLOCKS_MS);
setInterval(() => { if (live) pollBlocks(); }, BLOCKS_MS * 8);
setInterval(pollMining, MINING_MS);
const tickAges = () => document.querySelectorAll('#blocks .ago, #tip-age[data-time]:not([data-time=""])')
  .forEach((a) => { a.textContent = fmtAgo(Number(a.dataset.time)); });
setInterval(tickAges, 1000);
// The wallet's calls wait on the same lock a syncing node holds: read it only while it is shown
setInterval(() => { if (!$('tab-wallet').hidden) pollWallet(); }, WALLET_MS);
document.querySelector('.tabs [data-tab="wallet"]').addEventListener('click', pollWallet);
