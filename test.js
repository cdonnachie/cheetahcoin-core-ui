'use strict';
// Run with: node --test
//
// The server's pure parts. Everything that talks to the node is left to a real node; what is
// worth testing here is the judgement calls, above all reading Cheetahcoin's time-dependent
// difficulty.
const test = require('node:test');
const assert = require('node:assert');
const {
  throwIfWarmingUp, cached, classifyFetchError, peerNetwork, splitUnits,
  encryptionOf, addressList, blockKind, blockMix, resetPeriods,
} = require('./server.js');
const { qrMatrix } = require('./public/qr.js');

test('block kinds: cheetah below 1, spike above 1e9, normal between', () => {
  // Cheetah difficulty is powLimit * 500, which GetDifficulty reports as 0.002
  assert.equal(blockKind(0.002), 'cheetah');
  assert.equal(blockKind(0.99), 'cheetah');
  assert.equal(blockKind(1), 'normal');
  assert.equal(blockKind(3.1e6), 'normal');
  assert.equal(blockKind(1e9), 'normal');
  // Spike difficulty is powLimit / 2e10
  assert.equal(blockKind(2e10), 'spike');
  // A header without a difficulty is not counted as work
  assert.equal(blockKind(undefined), 'cheetah');
});

test('block mix: counts each kind in the window, hashrate from normal blocks only', () => {
  const points = [
    { time: 99, diff: 1000 }, // before the window
    { time: 100, diff: 1000 },
    { time: 150, diff: 0.002 },
    { time: 160, diff: 2e10 },
    { time: 170, diff: 3000 },
    { time: 200, diff: 1000 }, // at the end, which is exclusive
  ];
  const mix = blockMix(points, 100, 200);
  assert.deepEqual({ ...mix, hashrate: undefined },
    { cheetah: 1, normal: 2, spike: 1, reset: 0, resetSeconds: 0, hashrate: undefined, seconds: 100 });
  // (1000 + 3000) * 2^32 hashes over 100 seconds; the spike's 2e10 must not count
  assert.equal(mix.hashrate, (4000 * 2 ** 32) / 100);
  assert.deepEqual(blockMix([], 0, 0), { cheetah: 0, normal: 0, spike: 0, reset: 0, resetSeconds: 0, hashrate: 0, seconds: 0 });
});

test('difficulty resets: the climb from 1 while blocks come 4x too fast', () => {
  // Period p of 720 blocks at difficulty diff, one block every gap seconds from t0
  const period = (p, diff, gap, t0) => Array.from({ length: 720 }, (_, i) => ({ height: p * 720 + i, time: t0 + i * gap, diff }));
  const points = [
    ...period(10, 6.4e6, 120, 0), // ordinary
    ...period(11, 1, 1, 90000), // reset to 1
    ...period(12, 4, 1, 91000), // climbing
    ...period(13, 16, 60, 92000), // climbing, but no longer 4x too fast
    ...period(14, 64, 1, 140000), // 4x, but the climb ended
  ];
  assert.deepEqual([...resetPeriods(points)], [11, 12]);
  const mix = blockMix(points, 0, 200000);
  assert.equal(mix.reset, 1440);
  assert.equal(mix.resetSeconds, 2 * 719);
  // An ordinary period at 4x the one before is not a reset
  assert.deepEqual([...resetPeriods([...period(1, 100, 1, 0), ...period(2, 400, 1, 1000)])], []);
});

test('encryption state: never encrypted, locked, unlocked, and an unlock that ran out', () => {
  assert.deepEqual(encryptionOf({ walletversion: 130000 }), { encryption: 'none', unlockedUntil: null });
  assert.deepEqual(encryptionOf({ unlocked_until: 0 }), { encryption: 'locked', unlockedUntil: null });
  const later = Math.floor(Date.now() / 1000) + 600;
  assert.deepEqual(encryptionOf({ unlocked_until: later }), { encryption: 'unlocked', unlockedUntil: later });
  // The node keeps the old time until its relock timer has run
  assert.equal(encryptionOf({ unlocked_until: Math.floor(Date.now() / 1000) - 5 }).encryption, 'locked');
});

test('addresses: given out ones held or not, change only while it holds, most held first', () => {
  const list = addressList(
    [{ address: 'A', amount: 0 }, { address: 'B', amount: 5 }],
    [{ address: 'B', amount: 2 }, { address: 'B', amount: 1.5 }, { address: 'C', amount: 10 }],
    [],
  );
  assert.deepEqual(list, [
    { address: 'C', chta: 10, maturing: 0 }, { address: 'B', chta: 3.5, maturing: 0 }, { address: 'A', chta: 0, maturing: 0 },
  ]);
});

test('addresses: mined coins still maturing count by address, other categories do not', () => {
  const list = addressList(
    [{ address: 'A', amount: 0 }],
    [],
    [
      { category: 'immature', address: 'M', amount: 50 },
      { category: 'immature', address: 'M', amount: 50 },
      { category: 'generate', address: 'M', amount: 50 }, // mature: in listunspent instead
      { category: 'orphan', address: 'O', amount: 50 },
      { category: 'receive', address: 'A', amount: 3 },
    ],
  );
  assert.deepEqual(list, [{ address: 'M', chta: 0, maturing: 100 }, { address: 'A', chta: 0, maturing: 0 }]);
});

test('QR: an address fits version 3, and the function patterns are where they belong', () => {
  const m = qrMatrix('CGTta3M4t3yXu8uRgkKvaWd2d8DQvDPnpL');
  assert.equal(m.length, 29);
  // Finder corners dark, the ring inside them light, the dark module beside the lower finder
  for (const [x, y] of [[0, 0], [28, 0], [0, 28]]) assert.equal(m[y][x], true);
  assert.equal(m[1][1], false);
  assert.equal(m[m.length - 8][8], true);
  assert.throws(() => qrMatrix('w'.repeat(181)));
});

test('a peer’s network is derived when the node is too old to report it', () => {
  assert.equal(peerNetwork({ network: 'cjdns', addr: '1.2.3.4:8537' }), 'cjdns', 'what the node says wins');
  assert.equal(peerNetwork({ addr: 'abcdefghij234567.onion:8537' }), 'onion');
  assert.equal(peerNetwork({ addr: '[2a01:4f8::1]:8537' }), 'ipv6');
  assert.equal(peerNetwork({ addr: '203.0.113.9:8537' }), 'ipv4');
  assert.equal(peerNetwork({}), 'ipv4', 'no address at all does not throw');
});

test('widget numbers carry their own unit', () => {
  assert.deepEqual(splitUnits(0, ['B', 'kB'], 1000), { text: '0', subtext: 'B' });
  assert.deepEqual(splitUnits(999, ['B', 'kB'], 1000), { text: '999', subtext: 'B' });
  assert.deepEqual(splitUnits(1500, ['B', 'kB', 'MB'], 1000), { text: '1.5', subtext: 'kB' });
  // Three figures or more lose the decimal rather than overflow the tile
  assert.deepEqual(splitUnits(250_000, ['B', 'kB', 'MB'], 1000), { text: '250', subtext: 'kB' });
});

test('a node still starting is raised, not read as an answer', () => {
  // The warmup check runs per call, so every entry in a batch carries its own -28 and the
  // batch itself succeeds
  const warming = { ok: false, code: -28, message: 'Loading block index...' };
  assert.throws(
    () => throwIfWarmingUp([{ ok: true, value: 1 }, warming]),
    (e) => e.code === -28 && /Loading block index/.test(e.message),
  );
  assert.doesNotThrow(() => throwIfWarmingUp([{ ok: false, code: -32601, message: 'Method not found' }]));
});

test('a cache round is shared, and its lifetime can depend on the result', async () => {
  let calls = 0;
  const once = cached(async () => ({ n: ++calls, ttl: 0 }), (v) => v.ttl);
  const [a, b] = await Promise.all([once(), once()]);
  assert.equal(calls, 1, 'two callers in the same round share one call');
  assert.equal(a.n, b.n);
  await once();
  assert.equal(calls, 2, 'a zero lifetime is asked again');

  let fails = 0;
  const failing = cached(async () => { fails++; throw new Error('nope'); }, () => 300000);
  await assert.rejects(failing());
  await assert.rejects(failing());
  assert.equal(fails, 2, 'a failure is never kept');
});

test('a node too busy to answer is not called absent', () => {
  // AbortSignal.timeout rejects with a TimeoutError; undici may pass it on directly or wrap it
  // as the cause of its own error. Either way the node is there, just not answering.
  const direct = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  assert.equal(classifyFetchError(direct).code, 'busy');
  const wrapped = Object.assign(new TypeError('fetch failed'), { cause: direct });
  assert.equal(classifyFetchError(wrapped).code, 'busy');
  assert.match(classifyFetchError(direct).message, /verifying blocks/);
  const refused = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('connect ECONNREFUSED'), { name: 'Error' }),
  });
  assert.equal(classifyFetchError(refused).code, 'unreachable');
  assert.equal(classifyFetchError(undefined).code, 'unreachable');
});
