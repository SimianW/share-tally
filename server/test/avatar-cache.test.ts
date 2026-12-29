import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { createAvatarCache, MAX_AGE_MS, type AvatarImages } from '../src/identity/avatar-cache.js';

const MINUTE = 60_000;
const images = (name: string): AvatarImages => ({ imageUrl: `https://example.com/${name}`, fallbackImageUrl: null });

const unhandled: unknown[] = [];
const onUnhandled = (error: unknown) => { unhandled.push(error); };
beforeEach(() => {
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-01-01T00:00:00Z') });
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
});
afterEach(async () => {
  await settle();
  process.off('unhandledRejection', onUnhandled);
  mock.timers.reset();
  assert.deepEqual(unhandled, []);
});

// Every lookup stays open until the test answers it.
function setup() {
  const lookups: { id: string; resolve: (value: AvatarImages | null) => void; reject: (error: Error) => void }[] = [];
  const read = createAvatarCache(id => new Promise((resolve, reject) => { lookups.push({ id, resolve, reject }); }));
  // The value a read returned without waiting for a lookup, or 'waiting'.
  const now = (id = 'alice') => Promise.race([read(id), settle('waiting' as const)]);
  const answer = async (value: AvatarImages | null) => { await settle(); lookups.at(-1)!.resolve(value); await settle(); };
  const fail = async () => { await settle(); lookups.at(-1)!.reject(new Error('Clerk is down')); await settle(); };
  return { lookups, read, now, answer, fail };
}
async function known(name = 'old') {
  const cache = setup();
  const first = cache.read('alice');
  await cache.answer(images(name));
  assert.deepEqual(await first, images(name));
  return cache;
}

test('simultaneous first reads wait for one lookup', async () => {
  const { read, lookups, answer } = setup();
  const reads = [read('alice'), read('alice'), read('alice')];
  await answer(images('old'));
  assert.deepEqual(await Promise.all(reads), Array(3).fill(images('old')));
  assert.equal(lookups.length, 1);
});

test('simultaneous reads after expiry all return at once and share one refresh', async () => {
  const { now, lookups, answer } = await known();
  mock.timers.tick(5 * MINUTE - 1);
  assert.deepEqual(await now(), images('old'));
  assert.equal(lookups.length, 1, 'fresh images need no lookup');
  mock.timers.tick(1);
  assert.deepEqual(await Promise.all([now(), now(), now()]), Array(3).fill(images('old')));
  assert.deepEqual(await now(), images('old'), 'a later read during the refresh does not wait either');
  assert.equal(lookups.length, 2);
  await answer(images('old'));
  assert.deepEqual(await now(), images('old'));
  assert.equal(lookups.length, 2);
});

for (const [change, value] of [['changed', images('new')], ['removed', { imageUrl: null, fallbackImageUrl: null }], ['missing user', null]] as const)
  test(`${change}: the known picture is returned once more, then the current answer`, async () => {
    const { now, answer } = await known();
    mock.timers.tick(5 * MINUTE);
    assert.deepEqual(await now(), images('old'));
    await answer(value);
    assert.deepEqual(await now(), value);
  });

test('an outage keeps the known picture and retries after 30 seconds until Clerk recovers', async () => {
  const { now, lookups, answer, fail } = await known();
  mock.timers.tick(5 * MINUTE);
  assert.deepEqual(await now(), images('old'));
  await fail();
  mock.timers.tick(30_000 - 1);
  assert.deepEqual(await now(), images('old'));
  assert.equal(lookups.length, 2, 'no retry yet');
  mock.timers.tick(1);
  assert.deepEqual(await now(), images('old'));
  assert.equal(lookups.length, 3);
  await answer(images('new'));
  assert.deepEqual(await now(), images('new'));
});

test('past the maximum age a read waits for the current picture', async () => {
  const { read, now, answer } = await known();
  mock.timers.tick(MAX_AGE_MS - 1);
  assert.deepEqual(await now(), images('old'));
  mock.timers.tick(1);
  assert.equal(await now(), 'waiting', 'joins the refresh already running');
  const waiting = read('alice');
  await answer(images('new'));
  assert.deepEqual(await waiting, images('new'));
});

test('failed refreshes do not extend the maximum age', async () => {
  const { read, now, fail } = await known();
  mock.timers.tick(MAX_AGE_MS - MINUTE);
  assert.deepEqual(await now(), images('old'));
  await fail();
  mock.timers.tick(MINUTE);
  const waiting = read('alice');
  assert.equal(await now(), 'waiting');
  await fail();
  assert.equal(await waiting, null);
});

test('a lookup that fails or answers after its deadline changes nothing', async () => {
  for (const settleLate of ['reject', 'resolve'] as const) {
    const { now, lookups } = await known();
    mock.timers.tick(5 * MINUTE);
    assert.deepEqual(await now(), images('old'));
    mock.timers.tick(1500);
    await settle();
    if (settleLate === 'reject') lookups[1]!.reject(new Error('late')); else lookups[1]!.resolve(images('late'));
    await settle();
    assert.deepEqual(await now(), images('old'));
    assert.equal(lookups.length, 2);
    mock.timers.tick(30_000);
    assert.deepEqual(await now(), images('old'));
    assert.equal(lookups.length, 3, 'the timed-out refresh is retried');
  }
});

test('users are cached separately', async () => {
  const { read, now, lookups, answer } = await known();
  const bob = read('bob');
  await answer(images('bob'));
  assert.deepEqual(await bob, images('bob'));
  assert.deepEqual(await now(), images('old'));
  assert.deepEqual(lookups.map(lookup => lookup.id), ['alice', 'bob']);
});
