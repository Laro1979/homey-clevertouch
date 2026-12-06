'use strict';

// Offline-test af hængende boost (lib/boost-hang.js) — kalder ikke LVI.
// Forløbene bygger på de rigtige reads fra 2026-11-24 og 2026-12-06 (se PROJECT.md, A2d).
// Kør: node test/boost-hang.js

const assert = require('assert');
const bh = require('../lib/boost-hang');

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

const MIN = 60 * 1000;
const T0 = Date.UTC(2026, 11, 6, 16, 0, 0);

/** Kør en række polls: [minut, isBoost, timeBoost, pickerId, waiting?] → sidste resultat og alle handlinger */
function run(polls, startState = null, hooks = {}) {
    let state = startState;
    const actions = [];
    let last = null;
    for (const [min, isBoost, timeBoost, pickerId, waiting] of polls) {
        const now = T0 + min * MIN;
        if (hooks[min]) {
            state = hooks[min](state, now);
        }
        last = bh.evaluatePoll(state, { isBoost, timeBoost, pickerId, waiting: !!waiting }, now);
        state = last.state;
        actions.push(last.action);
    }
    return { last, state, actions };
}

console.log('Hængende boost (A2d):');

check('Ingen boost: tilstanden gemmes, ingen handling', () => {
    const { last } = run([[0, false, 300, 'program']]);
    assert.strictEqual(last.action, bh.ACTION_NONE);
    assert.strictEqual(last.state.modeBeforeBoost, 'program');
});

check('Boost fra appen, skyen hænger (som 2026-12-06 17:26): vis program efter 3 min, send intet', () => {
    const { last, actions } = run([
        [0, false, 300, 'program'],
        [1, true, 120, 'boost'],
        [2, true, 60, 'boost'],
        [3, true, 60, 'boost'],
        [4, true, 60, 'boost'],
        [5, true, 60, 'boost'],
    ]);
    assert.deepStrictEqual(actions.slice(0, 5), ['none', 'none', 'none', 'none', 'none']);
    assert.strictEqual(last.action, bh.ACTION_DISPLAY);
    assert.strictEqual(last.mode, 'program');
});

check('Præcis 3 min efter første poll med 60 tæller som hængende', () => {
    const { last } = run([[0, false, 300, 'comfort'], [1, true, 60, 'boost'], [4, true, 60, 'boost']]);
    assert.strictEqual(last.action, bh.ACTION_DISPLAY);
});

check('Skyen følger selv med efter ca. 1 min (som Homey-testen): ingen handling', () => {
    const { actions, last } = run([
        [0, false, 300, 'comfort'],
        [1, true, 240, 'boost'],
        [2, true, 180, 'boost'],
        [3, true, 180, 'boost'],
        [4, true, 60, 'boost'],
        [5, false, 300, 'program'],
    ], null, { 1: (s, now) => bh.markBoostFromHomey(s, now - 30000) });
    assert.ok(actions.every(a => a === 'none'));
    assert.strictEqual(last.state.modeBeforeBoost, 'program');
    assert.strictEqual(last.state.fromHomey, null);
});

check('Boost fra Homey, skyen hænger: send den gemte tilstand', () => {
    const { last } = run([
        [0, false, 300, 'program'],
        [1, true, 300, 'boost'],
        [5, true, 60, 'boost'],
        [8, true, 60, 'boost'],
    ], null, { 1: (s, now) => bh.markBoostFromHomey(s, now) });
    assert.strictEqual(last.action, bh.ACTION_RESTORE);
    assert.strictEqual(last.mode, 'program');
});

check('Forældet read lige efter Homeys setBoost sletter ikke "fra Homey"', () => {
    const { state } = run([
        [0, false, 300, 'program'],
        [1, false, 300, 'program', true],
        [2, true, 240, 'boost'],
    ], null, { 1: (s, now) => bh.markBoostFromHomey(s, now) });
    assert.ok(state.fromHomey, 'fromHomey skal stadig være sat');
    assert.strictEqual(state.modeBeforeBoost, 'program');
});

check('Forældet read gemmer ikke en tilstand (venter på brugerens valg)', () => {
    const { state } = run([[0, false, 300, 'program'], [1, false, 300, 'comfort', true]]);
    assert.strictEqual(state.modeBeforeBoost, 'program');
});

check('Højst 3 forsøg på at rette skyen, derefter kun visning', () => {
    let state = null;
    const results = [];
    const polls = [
        [0, false, 300, 'eco'], [1, true, 300, 'boost'], [5, true, 60, 'boost'],
        [8, true, 60, 'boost'], [9, true, 60, 'boost'], [10, true, 60, 'boost'], [11, true, 60, 'boost'],
    ];
    for (const [min, isBoost, timeBoost, pickerId] of polls) {
        const now = T0 + min * MIN;
        if (min === 1) state = bh.markBoostFromHomey(state, now);
        const r = bh.evaluatePoll(state, { isBoost, timeBoost, pickerId, waiting: false }, now);
        state = r.state;
        if (r.action === bh.ACTION_RESTORE) state = bh.countRestoreAttempt(state);
        results.push(r.action);
    }
    assert.deepStrictEqual(results.slice(3), ['restore', 'restore', 'restore', 'display']);
});

check('Forlænget boost (time_boost stiger) nulstiller uret', () => {
    const { last } = run([
        [0, false, 300, 'comfort'],
        [1, true, 60, 'boost'],
        [3, true, 600, 'boost'],
        [4, true, 60, 'boost'],
        [6, true, 60, 'boost'],
    ]);
    assert.strictEqual(last.action, bh.ACTION_NONE, 'kun 2 min siden 60 igen');
});

check('Nyt boost fra appen efter Homeys boost: ikke længere "fra Homey"', () => {
    const { last } = run([
        [0, false, 300, 'comfort'],
        [1, true, 300, 'boost'],
        [5, true, 60, 'boost'],
        [6, true, 600, 'boost'],
        [15, true, 60, 'boost'],
        [19, true, 60, 'boost'],
    ], null, { 1: (s, now) => bh.markBoostFromHomey(s, now) });
    assert.strictEqual(last.action, bh.ACTION_DISPLAY);
});

check('Hængende boost uden gemt tilstand: vis boost som nu', () => {
    const { last } = run([[0, true, 60, 'boost'], [4, true, 60, 'boost']]);
    assert.strictEqual(last.action, bh.ACTION_NONE);
});

check('Lang boost (time_boost > 60): ingen handling', () => {
    const { actions } = run([[0, false, 300, 'comfort'], [1, true, 3600, 'boost'], [30, true, 1800, 'boost']]);
    assert.ok(actions.every(a => a === 'none'));
});

check('Ukendt time_boost: ingen handling', () => {
    const { last } = run([[0, false, 300, 'comfort'], [1, true, NaN, 'boost'], [10, true, NaN, 'boost']]);
    assert.strictEqual(last.action, bh.ACTION_NONE);
});

check('Slukket før boost huskes og vises som slukket', () => {
    const { last } = run([[0, false, 300, 'off'], [1, true, 60, 'boost'], [5, true, 60, 'boost']]);
    assert.strictEqual(last.mode, 'off');
});

check('Genstart: tilstanden fra store (JSON) virker videre', () => {
    const first = run([[0, false, 300, 'program'], [1, true, 60, 'boost']]);
    const restored = JSON.parse(JSON.stringify(first.state));
    const r = bh.evaluatePoll(restored, { isBoost: true, timeBoost: 60, pickerId: 'boost', waiting: false }, T0 + 4 * MIN);
    assert.strictEqual(r.action, bh.ACTION_DISPLAY);
    assert.strictEqual(r.mode, 'program');
});

check('Ødelagt eller tom store-værdi giver tom tilstand', () => {
    assert.deepStrictEqual(bh.normalizeState(null), bh.emptyState());
    assert.deepStrictEqual(bh.normalizeState('x'), bh.emptyState());
    assert.strictEqual(bh.normalizeState({ modeBeforeBoost: 'boost' }).modeBeforeBoost, null);
});

check('Boost slutter rigtigt efter hængende visning: ny tilstand gemmes, alt nulstilles', () => {
    const { last } = run([
        [0, false, 300, 'program'], [1, true, 60, 'boost'], [5, true, 60, 'boost'], [6, false, 180, 'program'],
    ]);
    assert.strictEqual(last.action, bh.ACTION_NONE);
    assert.strictEqual(last.state.lowSince, null);
    assert.strictEqual(last.state.restoreAttempts, 0);
});

console.log(`\n${passed} bestået, ${failed} fejlet`);
process.exit(failed ? 1 : 0);
