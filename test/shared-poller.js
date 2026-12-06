'use strict';

// Offline-test af den fælles læsning (lib/shared-poller.js, A5b) — kalder ikke LVI.
// Falske timere og et falsk ur; fetch tæller kald.
// Kør: node test/shared-poller.js

const assert = require('assert');
const { SharedPoller, NORMAL_MS, FAST_MS, FAST_WINDOW_MS } = require('../lib/shared-poller');

function makeClock() {
    let now = 0;
    let seq = 0;
    const timers = new Map();
    return {
        now: () => now,
        setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { fn, at: now + ms }); return id; },
        clearTimeout: (id) => { timers.delete(id); },
        pending: () => [...timers.values()].map(t => t.at - now).sort((a, b) => a - b),
        /** Spol frem og kør timere, der udløber undervejs */
        async advance(ms) {
            const end = now + ms;
            for (;;) {
                const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
                if (!next || next[1].at > end) break;
                now = next[1].at;
                timers.delete(next[0]);
                next[1].fn();
                await flush();
            }
            now = end;
            await flush();
        },
    };
}
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

function makePoller(clock, fetchImpl) {
    const calls = { fetch: 0 };
    const errors = [];
    const poller = new SharedPoller({
        fetch: async () => { calls.fetch += 1; return fetchImpl ? fetchImpl(calls.fetch) : { data: { n: calls.fetch } }; },
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        now: clock.now,
        error: (...a) => errors.push(a.join(' ')),
    });
    return { poller, calls, errors };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('5 radiatorer får samme svar fra én læsning', async () => {
    const clock = makeClock();
    const { poller, calls } = makePoller(clock);
    const got = [];
    for (let i = 0; i < 5; i++) poller.register(`R${i}`, (r) => got.push([i, r.data.n]));
    await poller.refresh();
    assert.strictEqual(calls.fetch, 1);
    assert.deepStrictEqual(got.map(g => g[1]), [1, 1, 1, 1, 1]);
});

test('samtidige refresh (fx 5 radiatorer ved app-start) giver én læsning', async () => {
    const clock = makeClock();
    const { poller, calls } = makePoller(clock);
    for (let i = 0; i < 5; i++) poller.register(`R${i}`, () => {});
    await Promise.all([poller.refresh(), poller.refresh(), poller.refresh(), poller.refresh(), poller.refresh()]);
    // Den første læser; de fire næste kom, mens den var i gang → præcis én ny bagefter
    assert.strictEqual(calls.fetch, 2);
});

test('normalt interval 2 min', async () => {
    const clock = makeClock();
    const { poller, calls } = makePoller(clock);
    poller.register('R', () => {});
    assert.deepStrictEqual(clock.pending(), [NORMAL_MS]);
    await clock.advance(NORMAL_MS - 1);
    assert.strictEqual(calls.fetch, 0);
    await clock.advance(1);
    assert.strictEqual(calls.fetch, 1);
    await clock.advance(NORMAL_MS);
    assert.strictEqual(calls.fetch, 2);
});

test('efter en ændring (nudge): hvert minut i 3 min, derefter 2 min igen', async () => {
    const clock = makeClock();
    const { poller, calls } = makePoller(clock);
    poller.register('R', () => {});
    poller.nudge();
    assert.deepStrictEqual(clock.pending(), [FAST_MS], 'timeren forkortes med det samme');
    await clock.advance(FAST_MS); // 1 min
    await clock.advance(FAST_MS); // 2 min
    await clock.advance(FAST_MS); // 3 min (vinduet slutter nu)
    assert.strictEqual(calls.fetch, 3);
    assert.deepStrictEqual(clock.pending(), [NORMAL_MS]);
    assert.ok(FAST_WINDOW_MS === 3 * FAST_MS);
});

test('refresh under en igangværende læsning giver én ny læsning bagefter (frisk efter skrivning)', async () => {
    const clock = makeClock();
    let release;
    const gate = new Promise(r => { release = r; });
    const { poller, calls } = makePoller(clock, async (n) => { if (n === 1) await gate; return { data: { n } }; });
    const seen = [];
    poller.register('R', (r) => seen.push(r.data.n));
    const first = poller.refresh();
    await flush();
    const second = poller.refresh(); // fx skrivning lige nu
    release();
    await Promise.all([first, second]);
    assert.strictEqual(calls.fetch, 2);
    assert.deepStrictEqual(seen, [1, 2]);
});

test('én radiators fejl stopper ikke de andre', async () => {
    const clock = makeClock();
    const { poller, errors } = makePoller(clock);
    const got = [];
    poller.register('A', () => { throw new Error('boom'); });
    poller.register('B', () => got.push('B'));
    await poller.refresh();
    assert.deepStrictEqual(got, ['B']);
    assert.ok(errors.some(e => e.includes('A') && e.includes('boom')));
});

test('fejl i læsningen: ingen radiator kaldes, næste læsning planlægges', async () => {
    const clock = makeClock();
    const { poller, calls, errors } = makePoller(clock, async (n) => { if (n === 1) throw new Error('ERR_DB'); return { data: { n } }; });
    const got = [];
    poller.register('R', (r) => got.push(r.data.n));
    await poller.refresh();
    assert.deepStrictEqual(got, []);
    assert.ok(errors.length === 1);
    assert.deepStrictEqual(clock.pending(), [NORMAL_MS]);
    await clock.advance(NORMAL_MS);
    assert.strictEqual(calls.fetch, 2);
    assert.deepStrictEqual(got, [2]);
});

test('kun én timer ad gangen, også efter mange refresh', async () => {
    const clock = makeClock();
    const { poller } = makePoller(clock);
    poller.register('R', () => {});
    for (let i = 0; i < 4; i++) await poller.refresh();
    poller.nudge();
    assert.strictEqual(clock.pending().length, 1);
});

test('sidste radiator afregistreret: timeren stopper', async () => {
    const clock = makeClock();
    const { poller, calls } = makePoller(clock);
    poller.register('A', () => {});
    poller.register('B', () => {});
    poller.unregister('A');
    assert.strictEqual(clock.pending().length, 1);
    poller.unregister('B');
    assert.strictEqual(clock.pending().length, 0);
    await clock.advance(10 * NORMAL_MS);
    assert.strictEqual(calls.fetch, 0);
});

(async () => {
    let passed = 0;
    let failed = 0;
    console.log('Fælles læsning (A5b):');
    for (const t of tests) {
        try {
            await t.fn();
            passed += 1;
            console.log(`  OK    ${t.name}`);
        } catch (err) {
            failed += 1;
            console.log(`  FEJL  ${t.name}: ${err.message}`);
        }
    }
    console.log(`\n${passed} bestået, ${failed} fejlet`);
    process.exit(failed ? 1 : 0);
})();
