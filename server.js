'use strict';
// Dashboard for a Cheetahcoin Core node. Serves the page in public/ and a small JSON API. The
// browser never talks to the node: only the calls below are made, none of which can spend,
// sign or move anything. The few that change something (settings, and the wallet's new
// address, encryption and unlock) take requests from the app's own page alone.
//
// Cheetahcoin Core is a Bitcoin Core 0.13.2 fork, so several fields a modern node reports are
// missing: connections_in/out, peer network, initialblockdownload, size_on_disk, uptime and
// waitfornewblock all arrived later. They are derived or left out rather than shown as blanks.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const dns = require('node:dns').promises;
const geo = require('./geo');

const PORT = Number(process.env.PORT || 3000);
const RPC_URL = `http://${process.env.RPC_HOST || '127.0.0.1'}:${process.env.RPC_PORT || 8536}/`;
const RPC_USER = process.env.RPC_USER || '';
const RPC_PASS = process.env.RPC_PASS || '';
const RPC_AUTH = 'Basic ' + Buffer.from(`${RPC_USER}:${RPC_PASS}`).toString('base64');

// Shown on the Connect tab, including the RPC credentials: a pool or wallet configured by hand
// needs them, and Umbrel's own Bitcoin app shows them for the same reason. Two things this
// depends on, both worth knowing. The app's "Require Umbrel login" setting is what keeps a
// browser on the home network out, so leaving it on matters. And other containers on the
// Umbrel's Docker network reach this server directly, without that proxy, so any app
// installed on the same device can read them here.
const CONNECT = {
  p2pPort: Number(process.env.P2P_PORT || 8537),
  rpcHost: process.env.RPC_HOST || '127.0.0.1',
  rpcPort: Number(process.env.RPC_PORT || 8536),
  rpcUser: RPC_USER,
  rpcPass: RPC_PASS,
};

// How long to wait for a call. A node verifying blocks holds cs_main for long stretches and
// simply does not answer while it does; that is a busy node, not an absent one, and the two
// have to be told apart or the page accuses a working node of being down.
const RPC_TIMEOUT = 15000;

const BLOCKS_SHOWN = 8;

class RpcError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// Why a request never got an answer. AbortSignal.timeout rejects with a TimeoutError, which
// undici may hand over directly or wrap as the cause of its own error, so both are checked.
// Anything else is a node that is not listening at all: still starting, or not running.
function classifyFetchError(e) {
  const timedOut = (e && e.name === 'TimeoutError') || (e && e.cause && e.cause.name === 'TimeoutError');
  return timedOut
    ? new RpcError('busy', `The node did not answer within ${Math.round(RPC_TIMEOUT / 1000)} seconds. It is most likely busy verifying blocks.`)
    : new RpcError('unreachable', 'The node is not answering yet.');
}

// A node that is still starting refuses every call with this code. The check runs per call, so
// in a batch each entry gets its own refusal and the batch itself succeeds.
const RPC_IN_WARMUP = -28;

// One JSON-RPC batch: [[method, params], ...] -> replies in the same order.
async function rpcRaw(calls, timeoutMs = RPC_TIMEOUT) {
  const body = JSON.stringify(calls.map(([method, params = []], id) => ({ jsonrpc: '1.0', id, method, params })));
  let res;
  try {
    res = await fetch(RPC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: RPC_AUTH },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw classifyFetchError(e);
  }
  if (res.status === 401) throw new RpcError('auth', 'The node refused the RPC credentials.');
  const text = await res.text();
  let replies;
  try { replies = JSON.parse(text); } catch { throw new RpcError('http', `RPC answered with HTTP ${res.status}.`); }
  // A node still starting answers a batch with one error object (code -28 and its init message)
  if (!Array.isArray(replies)) {
    const err = replies && replies.error;
    throw new RpcError(err ? err.code : 'http', err ? err.message : `RPC answered with HTTP ${res.status}.`);
  }
  replies.sort((a, b) => a.id - b.id);
  return replies;
}

// Throws on the first call that failed: for calls that are all expected to work.
async function rpcBatch(calls, timeoutMs) {
  return (await rpcRaw(calls, timeoutMs)).map((r) => {
    if (r.error) throw new RpcError(r.error.code, r.error.message);
    return r.result;
  });
}

// Keeps each call's own outcome, for calls whose failure is an answer.
async function rpcSettled(calls) {
  return (await rpcRaw(calls)).map((r) =>
    (r.error
      ? { ok: false, code: r.error.code, message: String(r.error.message || '') }
      : { ok: true, value: r.result }));
}

// Warming up is not a verdict about anything. Raising it lets the endpoint answer "starting",
// which the page already knows how to show, and leaves nothing behind in the cache.
function throwIfWarmingUp(replies) {
  const warming = replies.find((r) => !r.ok && r.code === RPC_IN_WARMUP);
  if (warming) throw new RpcError(RPC_IN_WARMUP, warming.message);
}

function peerNetwork(peer) {
  if (peer.network) return peer.network;
  const addr = String(peer.addr || '');
  if (/\.onion:/.test(addr)) return 'onion';
  return addr.startsWith('[') ? 'ipv6' : 'ipv4';
}

// Cheetahcoin's difficulty depends on block time (src/pow.cpp, "randomSpike"). A block more than
// 240 s after the one before it gets "cheetah" difficulty 0.002; one within 80 s may get a
// "spike" of about 2e10, which nobody can mine; otherwise the normal, retargeted difficulty.
// So consecutive blocks' difficulty jumps wildly, and only the normal ones say anything about
// how much work the network does.
function blockKind(difficulty) {
  if (!(difficulty >= 1)) return 'cheetah';
  return difficulty > 1e9 ? 'spike' : 'normal';
}

// Difficulty resets. When the block before a retarget is a cheetah block, the retarget starts
// from its 0.002 and clamps to difficulty 1; from there it can rise only 4x per 720 blocks, so
// thousands of near-free blocks come within hours. A retarget period belongs to such a climb
// when its normal difficulty is 1, or 4x that of the period before, which belonged to one; and
// it counts as a reset while its blocks came at least 4x faster than the target. Returns the
// period numbers (height / 720).
const RETARGET = 720;
function resetPeriods(points) {
  const periods = new Map(); // period -> {diff, first, last, count}
  for (const p of points) {
    if (p.height == null) continue;
    const n = Math.floor(p.height / RETARGET);
    let s = periods.get(n);
    if (!s) periods.set(n, (s = { diff: null, first: p.time, last: p.time, count: 0 }));
    s.count++;
    s.first = Math.min(s.first, p.time);
    s.last = Math.max(s.last, p.time);
    if (s.diff == null && blockKind(p.diff) === 'normal') s.diff = p.diff;
  }
  const resets = new Set();
  let climbing = false;
  let prev = null;
  for (const n of [...periods.keys()].sort((a, b) => a - b)) {
    const s = periods.get(n);
    const before = prev && prev.n === n - 1 ? prev.s : null;
    const fast = s.count < 2 || (s.last - s.first) / (s.count - 1) < SPACING / 4;
    climbing = fast && s.diff != null && (Math.abs(s.diff - 1) < 1e-6
      || (climbing && before && before.diff != null && Math.abs(s.diff / before.diff - 4) < 0.01));
    if (climbing) resets.add(n);
    prev = { n, s };
  }
  return resets;
}

// Counts of each kind between start (inclusive) and end (exclusive), and the hashrate the
// normal blocks imply: a block at difficulty 1 is 2^32 hashes of work. `reset` counts the normal
// blocks of difficulty resets, and `resetSeconds` the time they took.
function blockMix(points, start, end, resets = resetPeriods(points)) {
  const mix = { cheetah: 0, normal: 0, spike: 0, reset: 0, resetSeconds: 0, hashrate: 0, seconds: end - start };
  const spans = new Map();
  let work = 0;
  for (const p of points) {
    if (p.time < start || p.time >= end) continue;
    const kind = blockKind(p.diff);
    mix[kind]++;
    if (kind === 'normal') work += p.diff * 2 ** 32;
    const n = p.height == null ? null : Math.floor(p.height / RETARGET);
    if (kind === 'normal' && resets.has(n)) {
      mix.reset++;
      const s = spans.get(n);
      spans.set(n, s ? [Math.min(s[0], p.time), Math.max(s[1], p.time)] : [p.time, p.time]);
    }
  }
  for (const [a, b] of spans.values()) mix.resetSeconds += b - a;
  mix.hashrate = mix.seconds > 0 ? work / mix.seconds : 0;
  return mix;
}

async function status() {
  const [chain, net, peers, mempool, totals] = await rpcBatch([
    ['getblockchaininfo'], ['getnetworkinfo'], ['getpeerinfo'], ['getmempoolinfo'], ['getnettotals'],
  ]);
  // mediantime is the median of the last eleven blocks, not the tip's own timestamp. Ask the tip
  // header for its own time and difficulty, keeping mediantime as a fallback.
  const [tip] = await rpcSettled([['getblockheader', [chain.bestblockhash]]]);
  const tipTime = tip.ok ? tip.value.time : (chain.mediantime ?? null);
  const warnings = [].concat(chain.warnings || [], net.warnings || []).filter(Boolean);
  const inbound = peers.filter((p) => p.inbound).length;
  // Where this node is: the public address most peers say they see it at
  const seen = new Map();
  for (const p of peers) if (p.addrlocal) seen.set(p.addrlocal, (seen.get(p.addrlocal) || 0) + 1);
  const candidates = [...seen.entries()].sort((a, b) => b[1] - a[1]).map(([a]) => a)
    .concat((net.localaddresses || []).map((a) => (a.address.includes(':') ? `[${a.address}]` : a.address)));
  let home = null;
  for (const a of candidates) if ((home = geo.placeOf(a))) break;
  return {
    state: 'running',
    chain: {
      network: chain.chain,
      blocks: chain.blocks,
      headers: chain.headers,
      progress: chain.verificationprogress,
      ibd: chain.initialblockdownload ?? null,
      pruned: chain.pruned,
      tipTime,
      tipKind: tip.ok ? blockKind(tip.value.difficulty) : null,
    },
    node: {
      version: net.subversion,
      protocol: net.protocolversion,
      connections: net.connections,
      inbound,
      outbound: Math.max(0, (net.connections ?? peers.length) - inbound),
      active: net.networkactive ?? true,
      localAddresses: (net.localaddresses || []).map((a) => `${a.address}:${a.port}`),
      bytesSent: totals.totalbytessent,
      bytesRecv: totals.totalbytesrecv,
      home,
    },
    mempool: { txs: mempool.size, bytes: mempool.bytes, usage: mempool.usage, maxUsage: mempool.maxmempool ?? null },
    peers: peers.map((p) => ({
      id: p.id,
      addr: p.addr,
      network: peerNetwork(p),
      inbound: p.inbound,
      version: p.subver,
      height: p.synced_blocks ?? p.startingheight ?? null,
      ping: p.pingtime ?? null,
      since: p.conntime,
      sent: p.bytessent,
      recv: p.bytesrecv,
      place: geo.placeOf(p.addr),
    })),
    warnings,
  };
}

// Headers from `to` down to `from`, newest first
async function readRange(from, to, timeoutMs) {
  const heights = [];
  for (let h = to; h >= from; h--) heights.push(h);
  const hashes = await rpcBatch(heights.map((h) => ['getblockhash', [h]]), timeoutMs);
  const headers = await rpcBatch(hashes.map((hash) => ['getblockheader', [hash]]), timeoutMs);
  return headers.map((b) => ({ height: b.height, hash: b.hash, time: b.time, diff: b.difficulty }));
}

async function latestBlocks() {
  const [height] = await rpcBatch([['getblockcount']]);
  const blocks = await readRange(Math.max(0, height - BLOCKS_SHOWN + 1), height);
  return blocks.map((b) => ({ height: b.height, hash: b.hash, time: b.time, difficulty: b.diff, kind: blockKind(b.diff) }));
}

// The latest normal difficulty, found by walking back from the tip. Normal blocks are common,
// so the first batch almost always has one; a few more are allowed before giving up.
const NORMAL_BATCH = 50;
const NORMAL_BATCHES = 4;
let lastNormal = null; // { tip, height, difficulty, time }

async function normalDifficulty() {
  const [tip] = await rpcBatch([['getblockcount']]);
  if (lastNormal && lastNormal.tip === tip) return lastNormal;
  for (let i = 0, top = tip; i < NORMAL_BATCHES && top >= 0; i++, top -= NORMAL_BATCH) {
    const found = (await readRange(Math.max(0, top - NORMAL_BATCH + 1), top)).find((b) => blockKind(b.diff) === 'normal');
    if (found) return (lastNormal = { tip, height: found.height, difficulty: found.diff, time: found.time });
  }
  return { tip, height: null, difficulty: null, time: null };
}

// The node's own wallet: what it holds, its addresses, and whether it is encrypted. The changes
// the page can make, sending and key export among them, are in walletPost.
const ADDRESSES_SHOWN = 100;

// "none" for a wallet that was never encrypted; unlocked_until is only reported for one that was
function encryptionOf(info) {
  if (!info || !('unlocked_until' in info)) return { encryption: 'none', unlockedUntil: null };
  const until = Number(info.unlocked_until) || 0;
  return until > Date.now() / 1000
    ? { encryption: 'unlocked', unlockedUntil: until }
    : { encryption: 'locked', unlockedUntil: null };
}

// Addresses handed out by getnewaddress are in the address book, held or not; change addresses
// show up only while they hold something. CHTA held now, from the unspent outputs. What an
// address has received is not shown: listreceivedbyaddress leaves out mined coins. Mined coins
// short of 100 confirmations are in no unspent list either; listtransactions has them, as
// "immature", by address.
function addressList(received, unspent, transactions) {
  const byAddress = new Map();
  const entry = (address) => {
    if (!byAddress.has(address)) byAddress.set(address, { address, chta: 0, maturing: 0 });
    return byAddress.get(address);
  };
  for (const r of received) entry(r.address);
  for (const u of unspent) entry(u.address).chta += u.amount || 0;
  for (const t of transactions) {
    if (t.category === 'immature' && t.address) entry(t.address).maturing += t.amount || 0;
  }
  const total = (a) => a.chta + a.maturing;
  return [...byAddress.values()].sort((a, b) => total(b) - total(a) || a.address.localeCompare(b.address));
}

// Mined coins mature in 100 blocks, so the last 1,000 wallet transactions hold every maturing one
// unless the wallet also took in hundreds of others in that time
const TRANSACTIONS_READ = 1000;

async function wallet() {
  const [balance, info, unspent, received, transactions] = await rpcSettled([
    ['getbalance'], ['getwalletinfo'], ['listunspent', [0]], ['listreceivedbyaddress', [0, true]],
    ['listtransactions', ['*', TRANSACTIONS_READ, 0, true]],
  ]);
  throwIfWarmingUp([balance, info]);
  if (!balance.ok && /method not found|disabled/i.test(balance.message)) {
    return { enabled: false, chta: null };
  }
  const addresses = addressList(received.ok ? received.value : [], unspent.ok ? unspent.value : [],
    transactions.ok && Array.isArray(transactions.value) ? transactions.value : []);
  return {
    enabled: true,
    chta: balance.ok ? balance.value : null,
    chtaError: balance.ok ? null : balance.message,
    maturing: info.ok ? info.value.immature_balance ?? null : null,
    unconfirmed: info.ok ? info.value.unconfirmed_balance ?? null : null,
    hd: info.ok ? Boolean(info.value.hdmasterkeyid) : null,
    addresses: addresses.slice(0, ADDRESSES_SHOWN),
    addressesTotal: addresses.length,
    ...encryptionOf(info.ok ? info.value : null),
  };
}

// How long an unlock lasts. The last one is "until the node restarts": the node forgets the
// unlock at every start in any case.
const UNLOCK_SECONDS = [600, 3600, 86400, 100_000_000];
const MIN_PASSPHRASE = 8;
const RPC_PASSPHRASE_INCORRECT = -14;

const isText = (v, max = 1024) => typeof v === 'string' && v.length > 0 && v.length <= max;

// CHTA as typed: up to 8 decimals. Kept as a string to the node, so no float rounding on the way.
const AMOUNT = /^(?:0|[1-9]\d{0,10})(?:\.\d{1,8})?$/;
const RPC_INSUFFICIENT_FUNDS = -6;
// A P2PKH spend: version, counts and locktime; each signed input; each output
const TX_BASE = 10, TX_INPUT = 148, TX_OUTPUT = 34;
const coin = (n) => Math.round(n * 1e8) / 1e8;

async function checkAddress(address) {
  if (!isText(address, 100)) return null;
  const [v] = await rpcBatch([['validateaddress', [address.trim()]]]);
  return v && v.isvalid ? v : null;
}

// Runs fn with the wallet able to sign. A locked wallet is unlocked just for the call and locked
// again after it; one the user unlocked stays as it was.
async function withSigning(passphrase, fn) {
  const [info] = await rpcBatch([['getwalletinfo']]);
  if (encryptionOf(info).encryption !== 'locked') return fn();
  if (!isText(passphrase)) return [400, { error: 'Enter the wallet passphrase.' }];
  await rpcBatch([['walletpassphrase', [passphrase, 60]]]);
  try {
    return await fn();
  } finally {
    await rpcBatch([['walletlock']]).catch(() => {});
  }
}

// What a send costs, without signing or sending anything. fundrawtransaction picks the coins and
// the fee exactly as sendtoaddress would. "Everything" leaves no room for a fee on top, so its fee
// is the probe's, scaled from the probe's inputs to every spendable coin.
async function sendQuote(address, amount, all) {
  const [balance, unspent] = await rpcBatch([['getbalance'], ['listunspent', [0]]]);
  const coins = unspent.filter((u) => u.spendable !== false);
  if (all) {
    if (!(balance > 0) || !coins.length) return { error: 'The wallet has nothing it can spend yet.' };
    const probeAmount = Math.min(0.01, balance / 2).toFixed(8);
    const [raw] = await rpcBatch([['createrawtransaction', [[], { [address]: probeAmount }]]]);
    const [funded] = await rpcBatch([['fundrawtransaction', [raw]]]);
    const [decoded] = await rpcBatch([['decoderawtransaction', [funded.hex]]]);
    const size = (inputs, outputs) => TX_BASE + TX_INPUT * inputs + TX_OUTPUT * outputs;
    const fee = coin(funded.fee * size(coins.length, 1) / size(decoded.vin.length, decoded.vout.length));
    return { amount: balance, fee, receives: coin(balance - fee), inputs: coins.length, estimate: true };
  }
  const [raw] = await rpcBatch([['createrawtransaction', [[], { [address]: amount }]]]);
  const [funded] = await rpcBatch([['fundrawtransaction', [raw]]]);
  return { amount: Number(amount), fee: funded.fee, receives: Number(amount), estimate: false };
}

async function sendInput({ address, amount, all }) {
  const valid = await checkAddress(address);
  if (!valid) return { error: 'That is not a Cheetahcoin address.' };
  if (all) return { address: valid.address, all: true };
  const text = typeof amount === 'string' ? amount.trim() : '';
  if (!AMOUNT.test(text) || !(Number(text) > 0)) return { error: 'Enter an amount in CHTA, up to 8 decimal places.' };
  return { address: valid.address, amount: text, all: false };
}

// Each returns [status, body]. A passphrase is passed to the node and dropped: never logged,
// stored or sent back.
const WALLET_ACTIONS = {
  async address() {
    const [address] = await rpcBatch([['getnewaddress']]);
    return [200, { address }];
  },

  async unlock({ passphrase, seconds }) {
    if (!isText(passphrase)) return [400, { error: 'Enter the wallet passphrase.' }];
    if (!UNLOCK_SECONDS.includes(seconds)) return [400, { error: 'Choose how long to keep it unlocked.' }];
    await rpcBatch([['walletpassphrase', [passphrase, seconds]]]);
    return [200, { ok: true }];
  },

  async lock() {
    await rpcBatch([['walletlock']]);
    return [200, { ok: true }];
  },

  // The node stops once the wallet is encrypted; its entrypoint starts it again. This version
  // also gives an HD wallet a new seed, so an earlier copy of wallet.dat misses new addresses.
  async encrypt({ passphrase }) {
    if (!isText(passphrase) || passphrase.length < MIN_PASSPHRASE) {
      return [400, { error: `The passphrase needs at least ${MIN_PASSPHRASE} characters.` }];
    }
    await rpcBatch([['encryptwallet', [passphrase]]]);
    return [200, { ok: true }];
  },

  async passphrase({ old, passphrase }) {
    if (!isText(old)) return [400, { error: 'Enter the current passphrase.' }];
    if (!isText(passphrase) || passphrase.length < MIN_PASSPHRASE) {
      return [400, { error: `The new passphrase needs at least ${MIN_PASSPHRASE} characters.` }];
    }
    await rpcBatch([['walletpassphrasechange', [old, passphrase]]]);
    return [200, { ok: true }];
  },

  // The confirmation the page shows before a send
  async quote(body) {
    const input = await sendInput(body);
    if (input.error) return [400, input];
    const q = await sendQuote(input.address, input.amount, input.all);
    return q.error ? [400, q] : [200, { address: input.address, ...q }];
  },

  // "Everything" subtracts the fee from the amount, so the wallet ends up empty
  async send({ passphrase, ...body }) {
    const input = await sendInput(body);
    if (input.error) return [400, input];
    return withSigning(passphrase, async () => {
      const amount = input.all ? (await rpcBatch([['getbalance']]))[0] : input.amount;
      if (!(Number(amount) > 0)) return [400, { error: 'The wallet has nothing it can spend yet.' }];
      const [txid] = await rpcBatch([['sendtoaddress', [input.address, amount, '', '', input.all]]]);
      const [tx] = await rpcBatch([['gettransaction', [txid]]]);
      return [200, { txid, fee: tx && tx.fee != null ? -tx.fee : null }];
    });
  },

  // One address's private key, for importprivkey in another wallet. Sent back once and kept
  // nowhere: not logged, not cached.
  async key({ address, passphrase }) {
    const valid = await checkAddress(address);
    if (!valid) return [400, { error: 'That is not a Cheetahcoin address.' }];
    if (!valid.ismine) return [400, { error: 'This wallet does not hold the key to that address.' }];
    return withSigning(passphrase, async () => {
      const [key] = await rpcBatch([['dumpprivkey', [valid.address]]]);
      return [200, { address: valid.address, key }];
    });
  },
};

// What the node says, in the page's words where they help
function walletError(e) {
  if (e.code === RPC_PASSPHRASE_INCORRECT) return 'That is not the wallet\'s passphrase.';
  if (e.code === -12) return 'The wallet has run out of new addresses while locked. Unlock it, and it makes more.';
  // fundrawtransaction says so with a plain -4
  if (e.code === RPC_INSUFFICIENT_FUNDS || /insufficient funds/i.test(e.message)) return 'The wallet cannot spend that much with the fee on top. Mined coins count once they have 100 confirmations.';
  if (e.code === -13) return 'The wallet is locked. Enter its passphrase.';
  return e.message;
}

// Charts: the headers of the last 7 days, read once and then extended as blocks arrive
const SPACING = 120; // one block every two minutes
const DAY = 86400;
const KEEP = 7 * DAY;
const RANGES = { '24h': { span: DAY, bucket: 1800 }, '7d': { span: 7 * DAY, bucket: 7200 } };
const CHUNK = 1000;
let history = []; // [{height, hash, time, diff}] by height
let syncing = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readHeaders(from, to) {
  return (await readRange(from, to, 60000)).reverse();
}

async function syncHistory() {
  const [tip] = await rpcBatch([['getblockcount']]);
  // A reorg replaced the newest blocks: drop them and read them again
  while (history.length) {
    const last = history[history.length - 1];
    const [hash] = last.height <= tip ? await rpcBatch([['getblockhash', [last.height]]]) : [null];
    if (hash === last.hash) break;
    history.splice(Math.max(0, history.length - 100));
  }
  const next = history.length ? history[history.length - 1].height + 1 : tip + 1;
  // Far more than 7 days of blocks behind: start again
  if (tip - next > 2 * KEEP / SPACING) history = [];
  for (let h = history.length ? next : tip + 1; h <= tip; h += CHUNK) {
    history.push(...await readHeaders(h, Math.min(tip, h + CHUNK - 1)));
  }
  // Back to 7 days before the tip, a chunk at a time so the shorter range is ready first. The
  // chart's first bucket starts at a bucket boundary up to one bucket earlier, plus an hour for
  // block times that run behind the clock.
  const keepFrom = () => (history.length ? history[history.length - 1].time - KEEP - RANGES['7d'].bucket : 0);
  if (!history.length) history = await readHeaders(Math.max(0, tip - CHUNK + 1), tip);
  while (history[0].height > 0 && history[0].time > keepFrom()) {
    const to = history[0].height - 1;
    history.unshift(...await readHeaders(Math.max(0, to - CHUNK + 1), to));
  }
  const cut = history.findIndex((p) => p.time >= keepFrom() - 3600);
  if (cut > 0) history.splice(0, cut);
}

function refreshHistory() {
  if (!syncing) syncing = syncHistory().finally(() => { syncing = null; });
  return syncing;
}

// Brings the history up to date once the node has synchronised. Returns null when it covers
// `span` seconds before `end`, or else the answer to give instead.
async function historyFor(span, end) {
  const [chain] = await rpcBatch([['getblockchaininfo']]);
  if (chain.initialblockdownload || chain.blocks < chain.headers - 1) return { state: 'syncing' };
  // The first read of 7 days takes a while; answer with what is there after a few seconds
  const done = await Promise.race([refreshHistory().then(() => true, () => false), sleep(4000).then(() => false)]);
  const covered = history.length > 0 && (done || history[0].time <= end - span || history[0].height === 0);
  if (covered) return null;
  const reached = history.length ? end - history[0].time : 0;
  return { state: 'loading', progress: Math.max(0, Math.min(0.99, reached / span)) };
}

async function charts(rangeName) {
  const { span, bucket } = RANGES[rangeName];
  // Whole buckets only, ending at the last boundary before now
  const end = Math.floor(Date.now() / 1000 / bucket) * bucket;
  const start = end - span;
  const pending = await historyFor(span, end);
  if (pending) return pending;
  const buckets = [];
  for (let t = start; t < end; t += bucket) buckets.push({ t, cheetah: 0, normal: 0, spike: 0, work: 0, diff: 0 });
  for (const p of history) {
    if (p.time < start || p.time >= end) continue;
    const b = buckets[Math.floor((p.time - start) / bucket)];
    const kind = blockKind(p.diff);
    b[kind]++;
    if (kind === 'normal') {
      b.work += p.diff * 2 ** 32;
      b.diff += p.diff;
    }
  }
  return {
    state: 'running',
    range: rangeName,
    bucket,
    targetSpacing: SPACING,
    mix: blockMix(history, start, end),
    buckets: buckets.map((b) => ({
      t: b.t,
      cheetah: b.cheetah,
      normal: b.normal,
      spike: b.spike,
      hashrate: b.work / bucket,
      difficulty: b.normal ? b.diff / b.normal : null,
    })),
  };
}

// The mining tile: the latest normal difficulty, which works while syncing, and the block mix
// and estimated hashrate of the last 24 hours and 7 days, which need the chart history.
async function mining() {
  const normal = await normalDifficulty();
  const now = Math.floor(Date.now() / 1000);
  const pending = await historyFor(KEEP, now);
  const result = { state: 'running', normal: { height: normal.height, difficulty: normal.difficulty, time: normal.time } };
  if (pending) return { ...result, windows: null, windowsState: pending.state, progress: pending.progress ?? null };
  const resets = resetPeriods(history);
  return { ...result, windows: { '24h': blockMix(history, now - DAY, now + 1, resets), '7d': blockMix(history, now - KEEP, now + 1, resets) } };
}

// Settings page: writes SETTINGS_DIR/settings.conf, which the node image reads at each start,
// then stops the node over RPC; its entrypoint starts it again with the new settings.
const SETTINGS_DIR = process.env.SETTINGS_DIR || '';
const SETTINGS_FILE = SETTINGS_DIR && path.join(SETTINGS_DIR, 'settings.conf');
// Only requests from these may change settings: comma-separated host names, or `gateway` for the
// container's default gateway. On umbrelOS the proxy with the login runs on the host, so its
// requests arrive from the gateway; other containers on the shared network connect from their
// own addresses, without the login.
const TRUSTED_PROXY = (process.env.TRUSTED_PROXY || '').split(',').map((s) => s.trim()).filter(Boolean);
const MEMORY_MIB = Math.floor(os.totalmem() / 2 ** 20);
const SETTINGS = [
  { key: 'listen', bool: true, def: 1 },
  { key: 'maxconnections', min: 8, max: 1000, def: 125 },
  { key: 'maxuploadtarget', min: 0, max: 10_000_000, def: 0 },
  { key: 'blocksonly', bool: true, def: 0 },
  // The node image's user.conf starts at 1000 MiB
  { key: 'dbcache', min: 100, max: Math.max(1000, Math.floor(MEMORY_MIB / 2)), def: 1000 },
  { key: 'maxmempool', min: 5, max: 2000, def: 300 },
];

function readSettings() {
  const values = Object.fromEntries(SETTINGS.map((s) => [s.key, s.def]));
  let saved = false;
  try {
    for (const line of fs.readFileSync(SETTINGS_FILE, 'utf8').split('\n')) {
      const m = /^([a-z]+)=(\d+)$/.exec(line.trim());
      if (m && m[1] in values) values[m[1]] = Number(m[2]);
    }
    saved = true;
  } catch { /* not saved yet: the defaults apply */ }
  return { values, saved };
}

function settingsInfo() {
  if (!SETTINGS_FILE) return { enabled: false };
  const { values, saved } = readSettings();
  return {
    enabled: true,
    saved,
    values,
    limits: Object.fromEntries(SETTINGS.map((s) => [s.key, s.bool ? { bool: true, def: s.def } : { min: s.min, max: s.max, def: s.def }])),
    memoryMib: MEMORY_MIB,
  };
}

// Returns an error message, or null after the settings are written and the node told to stop
async function saveSettings(input) {
  if (!input || typeof input !== 'object') return 'Expected the settings as JSON.';
  const lines = ['# Written by the dashboard\'s Settings page. Read by the node at each start.'];
  for (const s of SETTINGS) {
    const v = input[s.key];
    if (s.bool ? v !== 0 && v !== 1 : !Number.isInteger(v) || v < s.min || v > s.max) {
      return s.bool ? `${s.key} must be on or off.` : `${s.key} must be a whole number from ${s.min} to ${s.max}.`;
    }
    lines.push(`${s.key}=${v}`);
  }
  const tmp = `${SETTINGS_FILE}.tmp`;
  try {
    fs.writeFileSync(tmp, lines.join('\n') + '\n', { mode: 0o644 });
    fs.renameSync(tmp, SETTINGS_FILE);
  } catch (e) {
    if (e.code === 'EACCES' || e.code === 'EPERM') return `The settings folder cannot be written (${SETTINGS_DIR}). Restarting the app fixes this.`;
    throw e;
  }
  await rpcBatch([['stop']]);
  return null;
}

// The IPv4 default gateway, from the kernel's routing table (little-endian hex)
function defaultGateway() {
  try {
    for (const line of fs.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1)) {
      const [, dest, gw] = line.trim().split(/\s+/);
      if (dest === '00000000' && gw && gw !== '00000000') {
        const n = parseInt(gw, 16);
        return [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, n >>> 24].join('.');
      }
    }
  } catch { /* not Linux */ }
  return null;
}

async function trustedClient(req) {
  if (!TRUSTED_PROXY.length) return true;
  const peer = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  for (const name of TRUSTED_PROXY) {
    if (name === 'gateway') {
      if (peer === defaultGateway()) return true;
      continue;
    }
    try {
      const addrs = await dns.lookup(name, { all: true });
      if (addrs.some((a) => a.address.replace(/^::ffff:/, '') === peer)) return true;
    } catch { /* not on this network */ }
  }
  return false;
}

// The body of a POST that changes something, or undefined once a refusal has been sent. A form
// on another site cannot send JSON, and a script there is stopped by the Origin check; other
// containers on the Umbrel's network are stopped by the trusted-proxy check.
async function trustedJson(req, res, what) {
  const origin = req.headers.origin;
  if (!/^application\/json\b/.test(req.headers['content-type'] || '')
      || (origin && (() => { try { return new URL(origin).host !== req.headers.host; } catch { return true; } })())) {
    sendJson(res, 403, { error: 'Refused.' });
    return undefined;
  }
  if (!await trustedClient(req)) {
    sendJson(res, 403, { error: `${what} only through the app's own page.` });
    return undefined;
  }
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 4096) {
      sendJson(res, 413, { error: 'Too large.' });
      return undefined;
    }
  }
  try { return JSON.parse(body); } catch { return null; }
}

async function settingsPost(req, res) {
  if (!SETTINGS_FILE) return sendJson(res, 404, { error: 'Settings are not enabled.' });
  const input = await trustedJson(req, res, 'Settings can be changed');
  if (input === undefined) return;
  try {
    const error = await saveSettings(input);
    sendJson(res, error ? 400 : 200, error ? { error } : { ok: true });
  } catch (e) {
    console.error(e);
    sendJson(res, 500, { error: e instanceof RpcError ? `Saved, but the node could not be restarted: ${e.message}` : 'The settings could not be saved.' });
  }
}

// One wallet change at a time: two at once (an unlock while a lock runs, say) could leave the
// wallet locked or unlocked other than as asked.
let walletBusy = false;

async function walletPost(req, res, name) {
  const action = Object.hasOwn(WALLET_ACTIONS, name) ? WALLET_ACTIONS[name] : null;
  if (!action) return sendJson(res, 404, { error: 'Not found.' });
  const input = await trustedJson(req, res, 'The wallet can be changed');
  if (input === undefined) return;
  if (walletBusy) return sendJson(res, 409, { error: 'Another wallet change is still running. Try again in a moment.' });
  walletBusy = true;
  try {
    const [code, body] = await action(input && typeof input === 'object' ? input : {});
    sendJson(res, code, body);
  } catch (e) {
    if (e instanceof RpcError) {
      // Each wrong guess costs a second, on top of the node's own key stretching
      if (e.code === RPC_PASSPHRASE_INCORRECT) await sleep(1000);
      sendJson(res, 400, { error: walletError(e) });
    } else {
      console.error(`wallet ${name}: ${e && e.name}`);
      sendJson(res, 500, { error: 'Internal error.' });
    }
  } finally {
    walletBusy = false;
    cachedWallet.invalidate();
  }
}

// Live updates: one watcher on the node for every open page, passed on as server-sent events
const clients = new Set();
const MAX_CLIENTS = 64;

function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}

// The tip as the watcher last saw it, for a busy answer to carry while syncing
let liveTip = null;
const WATCH_MS = 3000;

// There is no waitfornewblock on 0.13, so the tip is polled. Both calls take cs_main, so while
// the node is busy verifying blocks this waits with everything else; the height it last got
// through still moves the page's count.
async function watchBlocks() {
  let tip = null;
  for (;;) {
    try {
      const [height, hash] = await rpcBatch([['getblockcount'], ['getbestblockhash']]);
      liveTip = { height, hash, at: Date.now() };
      if (tip && hash !== tip) {
        cachedStatus.invalidate();
        cachedBlocks.invalidate();
        cachedMining.invalidate();
        for (const c of Object.values(cachedCharts)) c.invalidate();
        broadcast('block', { height, hash });
      }
      tip = hash;
      await sleep(WATCH_MS);
    } catch {
      tip = null;
      await sleep(5000);
    }
  }
}

function events(req, res) {
  if (clients.size >= MAX_CLIENTS) return send(res, 503, 'text/plain', 'Too many open pages');
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no',
    ...SECURITY_HEADERS,
  });
  res.write('retry: 5000\n\n');
  clients.add(res);
  // Proxies close connections that stay silent for too long
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(ping); clients.delete(res); });
}

// Repeated page loads and several open tabs share one RPC round per interval. Callers that
// arrive while a round is in flight share it whatever it turns out to be. A thrown error is
// never kept.
function cached(fn, ms) {
  const lifetime = typeof ms === 'function' ? ms : () => ms;
  let at = 0;
  let live = 0;
  let pending = null;
  const get = () => {
    if (pending && Date.now() - at < live) return pending;
    at = Date.now();
    live = Infinity;
    pending = fn().then(
      (value) => { live = lifetime(value); return value; },
      // Both: the in-flight lifetime set above would otherwise outlive the round that failed.
      (e) => { at = 0; live = 0; throw e; },
    );
    return pending;
  };
  // A new block makes the cached round out of date
  get.invalidate = () => { at = 0; live = 0; };
  return get;
}
const cachedStatus = cached(status, 2000);

// The last full reading, for a page that opens while the node is too busy to give one
let lastStatus = null;
const STATUS_PATIENCE = 3000;

// /api/status. A node verifying blocks can take tens of seconds to answer. Once a reading is
// in hand, the page gets that one (marked busy, with the live height) after a few seconds
// instead of a blank page; the slow round carries on and replaces it when it lands.
async function statusApi() {
  const round = cachedStatus().then((s) => { lastStatus = { status: s, at: Date.now() }; return s; });
  if (!lastStatus) return round;
  const timer = sleep(STATUS_PATIENCE).then(() => null);
  const s = await Promise.race([round, timer]);
  round.catch(() => {}); // still running; its failure is reported by the next request
  if (s) return s;
  throw new RpcError('busy', 'The node is busy verifying blocks and has not answered yet.');
}

// For the home-screen widgets: a fresh reading, or while the node is busy the last one with the
// live height
async function widgetStatus() {
  try {
    return await statusApi();
  } catch (e) {
    if (!(e instanceof RpcError && e.code === 'busy' && lastStatus)) throw e;
    const s = lastStatus.status;
    return liveTip ? { ...s, chain: { ...s.chain, blocks: Math.max(s.chain.blocks, liveTip.height) } } : s;
  }
}
const cachedBlocks = cached(latestBlocks, 5000);
const cachedWallet = cached(wallet, 5000);
const cachedMining = cached(mining, 15000);
const cachedCharts = Object.fromEntries(Object.keys(RANGES).map((r) => [r, cached(() => charts(r), 5000)]));

// Widgets for the umbrelOS home screen. umbreld fetches these on the app network and draws
// them; `text` and `subtext` of a four-stats item are a value and its unit. Node facts only:
// a wallet balance on the home screen is more exposure than this page needs to create.
function splitUnits(n, units, step) {
  let i = 0;
  while (n >= step && i < units.length - 1) { n /= step; i++; }
  return { text: i === 0 || n >= 100 ? String(Math.round(n)) : n.toFixed(1), subtext: units[i] };
}
const bytesItem = (n) => splitUnits(n || 0, ['B', 'kB', 'MB', 'GB', 'TB'], 1000);
const hashItem = (n) => splitUnits(n || 0, ['H/s', 'kH/s', 'MH/s', 'GH/s', 'TH/s', 'PH/s', 'EH/s'], 1000);

async function widgetStats() {
  let s;
  try { s = await widgetStatus(); } catch { s = null; }
  const ok = s && s.state === 'running';
  // The estimate needs the chart history; a widget does not wait long for it
  let m = null;
  if (ok) {
    try { m = await Promise.race([cachedMining(), sleep(3000).then(() => null)]); } catch { m = null; }
  }
  const day = m && m.windows ? m.windows['24h'] : null;
  const dash = { text: '–', subtext: '' };
  return {
    type: 'four-stats',
    refresh: '5s',
    link: '',
    items: [
      { title: 'Connections', ...(ok ? { text: String(s.node.connections), subtext: 'peers' } : dash) },
      { title: 'Mempool', ...(ok ? bytesItem(s.mempool.bytes) : dash) },
      { title: 'Est. hashrate', ...(day && day.normal ? hashItem(day.hashrate) : dash) },
      { title: 'Block', ...(ok ? { text: String(s.chain.blocks), subtext: s.chain.network } : dash) },
    ],
  };
}

async function widgetSync() {
  const widget = (text, progress, progressLabel) =>
    ({ type: 'text-with-progress', refresh: '2s', link: '', title: 'Blockchain sync', text, progress, progressLabel });
  let s;
  try { s = await widgetStatus(); } catch (e) {
    s = e instanceof RpcError ? { state: e.code === -28 || e.code === 'unreachable' ? 'starting' : e.code === 'busy' ? 'busy' : 'error', message: e.message } : null;
  }
  // Busy with no reading yet: a node that started mid-sync
  if (s && s.state === 'busy') return widget('Syncing', 0, liveTip ? `Block ${liveTip.height.toLocaleString('en-US')}` : 'Busy verifying blocks');
  if (!s || s.state === 'error') return widget('Error', 0, s ? s.message : 'Internal error.');
  if (s.state === 'starting') {
    const m = /(\d+)%\s*$/.exec(s.message || '');
    return widget('Starting', m ? Number(m[1]) / 100 : 0, (s.message || '').replace(/\s*\d+%\s*$/, ''));
  }
  const { blocks, headers, ibd, progress } = s.chain;
  if (ibd === false && blocks >= headers - 1) return widget('100%', 1, 'Synced');
  if (ibd === null && blocks >= headers && headers > 0) return widget('100%', 1, 'Synced');
  // Floored so it never reads 100% before the tip
  const pct = Math.floor((progress || 0) * 10000) / 100;
  return widget(`${pct}%`, pct / 100, `Block ${blocks.toLocaleString('en-US')} of ${headers.toLocaleString('en-US')}`);
}

const PUBLIC = path.join(__dirname, 'public');
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ttf': 'font/ttf', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8',
};
// Only the files present at start are served; nothing outside public/ can be named in a URL
const FILES = new Map();
(function collect(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collect(full);
    else FILES.set('/' + path.relative(PUBLIC, full).split(path.sep).join('/'), full);
  }
})(PUBLIC);

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

function send(res, code, type, body, extra = {}) {
  res.writeHead(code, { 'Content-Type': type, ...SECURITY_HEADERS, ...extra });
  res.end(body);
}

function sendJson(res, code, value) {
  send(res, code, 'application/json; charset=utf-8', JSON.stringify(value), { 'Cache-Control': 'no-store' });
}

async function api(res, fn) {
  try {
    sendJson(res, 200, await fn());
  } catch (e) {
    if (e instanceof RpcError) {
      // Three different things, and the page shows each of them differently: a node that has
      // not finished starting, one that is alive but too busy to answer, and a real failure.
      // A busy node still says how far it has got, through the block watcher.
      const state = e.code === RPC_IN_WARMUP || e.code === 'unreachable' ? 'starting'
        : e.code === 'busy' ? 'busy'
          : 'error';
      const busy = state === 'busy';
      const tip = busy && liveTip ? { height: liveTip.height, at: liveTip.at } : undefined;
      const last = busy && fn === statusApi && lastStatus ? lastStatus : undefined;
      sendJson(res, 200, { state, message: e.message, tip, last: last && last.status, lastAt: last && last.at });
    } else {
      console.error(e);
      sendJson(res, 500, { state: 'error', message: 'Internal error.' });
    }
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'POST' && url.pathname === '/api/settings') return settingsPost(req, res);
  if (req.method === 'POST' && url.pathname.startsWith('/api/wallet/')) return walletPost(req, res, url.pathname.slice(12));
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'text/plain', 'Method not allowed');
  if (url.pathname === '/api/settings') return sendJson(res, 200, settingsInfo());
  if (url.pathname === '/api/events') return events(req, res);
  if (url.pathname === '/api/charts') return api(res, cachedCharts[url.searchParams.get('range')] || cachedCharts['24h']);
  if (url.pathname === '/api/status') return api(res, statusApi);
  if (url.pathname === '/api/blocks') return api(res, cachedBlocks);
  if (url.pathname === '/api/mining') return api(res, cachedMining);
  if (url.pathname === '/api/wallet') return api(res, cachedWallet);
  if (url.pathname === '/api/connect') return sendJson(res, 200, CONNECT);
  if (url.pathname === '/api/widget/stats') return widgetStats().then((w) => sendJson(res, 200, w));
  if (url.pathname === '/api/widget/sync') return widgetSync().then((w) => sendJson(res, 200, w));
  const file = FILES.get(url.pathname === '/' ? '/index.html' : url.pathname);
  if (!file) return send(res, 404, 'text/plain', 'Not found');
  const type = TYPES[path.extname(file)] || 'application/octet-stream';
  // Page code is revalidated so an updated image takes effect at once; fonts and logos rarely change
  const cache = /\.(ttf|svg|png)$|globe-land\.json$/.test(file) ? 'public, max-age=86400' : 'no-cache';
  send(res, 200, type, fs.readFileSync(file), { 'Cache-Control': cache });
});

// Required by the tests, which exercise the pure parts without binding a port.
if (require.main === module) {
  // Started as root (the Umbrel app does this), only to hand the settings folder to the user the
  // server runs as: an app update has Docker create a new folder, owned by root. Then drops to it.
  if (process.getuid && process.getuid() === 0) {
    const [uid, gid] = (process.env.RUN_AS || '1000:1000').split(':').map(Number);
    if (SETTINGS_DIR) {
      fs.mkdirSync(SETTINGS_DIR, { recursive: true });
      fs.chownSync(SETTINGS_DIR, uid, gid);
      try { fs.chownSync(SETTINGS_FILE, uid, gid); } catch { /* not saved yet */ }
    }
    process.setgroups([]);
    process.setgid(gid);
    process.setuid(uid);
  }
  server.listen(PORT, () => console.log(`Cheetahcoin Core dashboard on port ${PORT}, node RPC at ${RPC_URL}`));
  watchBlocks();
  // Node as PID 1 ignores SIGTERM unless told otherwise; nothing here needs flushing
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));
}

module.exports = {
  throwIfWarmingUp, cached, classifyFetchError, peerNetwork, splitUnits, server,
  encryptionOf, addressList, blockKind, blockMix, resetPeriods,
};
