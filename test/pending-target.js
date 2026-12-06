'use strict';

// Offline-test af at Homey holder en ny måltemperatur fast (lib/pending-target.js) — kalder ikke LVI.
// Forløbet bygger på en observation fra en live-test 2026-12-06: 22 → 22,5 °C; read viste 22 i over 30 s.
// Kør: node test/pending-target.js

const assert = require('assert');
const pt = require('../lib/pending-target');

let passed = 0;
let failed = 0;

function check(name, fn) {
    try {
        fn();
        passed += 1;
        console.log(`  OK    ${name}`);
    } catch (err) {
        failed += 1;
        console.log(`  FEJL  ${name}: ${err.message}`);
    }
}

const T0 = 1000000;
const S = 1000;

console.log('Hold måltemperatur fast (A10):');

check('Ingen ny værdi: vis read', () => {
    const r = pt.evaluate(null, 22, T0);
    assert.strictEqual(r.show, true);
    assert.strictEqual(r.event, 'none');
});

check('Forældet read 4 s efter (22 i stedet for 22,5): skyderen bliver på 22,5', () => {
    const p = pt.startHold(22.5, T0);
    const r = pt.evaluate(p, 22, T0 + 4 * S);
    assert.strictEqual(r.show, false);
    assert.strictEqual(r.event, 'waiting');
    assert.deepStrictEqual(r.pending, p);
});

check('Read viser 22,5: bekræftet, vis og glem', () => {
    const p = pt.startHold(22.5, T0);
    const r = pt.evaluate(p, 22.5, T0 + 40 * S);
    assert.strictEqual(r.show, true);
    assert.strictEqual(r.event, 'confirmed');
    assert.strictEqual(r.pending, null);
});

check('LVI-værdi med decimaler (707 → 21,4999…) matcher 21,5', () => {
    const p = pt.startHold(21.5, T0);
    const r = pt.evaluate(p, (707 - 320) / 18, T0 + 30 * S);
    assert.strictEqual(r.event, 'confirmed');
});

check('Efter 150 s uden bekræftelse: vis LVI\'s værdi og glem', () => {
    const p = pt.startHold(22.5, T0);
    const r = pt.evaluate(p, 22, T0 + pt.HOLD_MS);
    assert.strictEqual(r.show, true);
    assert.strictEqual(r.event, 'expired');
    assert.strictEqual(r.pending, null);
});

check('Lige før 150 s: holdes stadig', () => {
    const p = pt.startHold(22.5, T0);
    assert.strictEqual(pt.evaluate(p, 22, T0 + pt.HOLD_MS - 1).show, false);
});

check('Flere tryk i træk: den sidste værdi holdes', () => {
    let p = pt.startHold(22.5, T0);
    p = pt.startHold(23, T0 + 2 * S);
    assert.strictEqual(pt.evaluate(p, 22.5, T0 + 10 * S).show, false);
    assert.strictEqual(pt.evaluate(p, 23, T0 + 40 * S).event, 'confirmed');
});

check('Read uden måltemperatur (null): holdes, til tiden er gået', () => {
    const p = pt.startHold(22.5, T0);
    assert.strictEqual(pt.evaluate(p, null, T0 + 10 * S).show, false);
    assert.strictEqual(pt.evaluate(p, NaN, T0 + pt.HOLD_MS).event, 'expired');
});

check('startHold afrunder til 0,5 °C', () => {
    assert.strictEqual(pt.startHold(22.4, T0).celsius, 22.5);
    assert.strictEqual(pt.startHold(22.2, T0).celsius, 22);
});

console.log(`\n${passed} bestået, ${failed} fejlet`);
process.exit(failed ? 1 : 0);
