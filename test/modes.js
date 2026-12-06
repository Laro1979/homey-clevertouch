'use strict';

// Offline-test af tilstandsnumrene i lib/modes.js — kalder ikke LVI.
// Facit: hemphen/clevertouch (devices/radiator.py): 0 komfort, 1 slukket, 2 frost, 3 eco, 4 boost, 11 program.
// Læses desuden: 8 = program (komfort-periode), 14 = slukket.
// Kør: node test/modes.js

const assert = require('assert');
const modes = require('../lib/modes');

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

const FACIT_WRITE = {
    comfort: '0',
    off: '1',
    frost: '2',
    eco: '3',
    boost: '4',
    program: '11',
};

const FACIT_READ = {
    0: 'comfort',
    1: 'off',
    2: 'frost',
    3: 'eco',
    4: 'boost',
    8: 'program',
    11: 'program',
    14: 'off',
};

console.log('\nHomey-tilstand → LVI-tal (det der skrives):');
for (const [pickerId, gv] of Object.entries(FACIT_WRITE)) {
    check(`${pickerId} → ${gv}`, () => assert.strictEqual(modes.SEMANTIC_TO_GV[pickerId], gv));
}
check('ingen ekstra Homey-tilstande', () =>
    assert.deepStrictEqual(Object.keys(modes.SEMANTIC_TO_GV).sort(), Object.keys(FACIT_WRITE).sort()));

console.log('\nLVI-tal → Homey-tilstand (det der læses):');
for (const [gv, pickerId] of Object.entries(FACIT_READ)) {
    check(`${gv} → ${pickerId}`, () => assert.strictEqual(modes.pickerIdForGv(gv), pickerId));
    check(`${gv} (tal) → ${pickerId}`, () => assert.strictEqual(modes.pickerIdForGv(Number(gv)), pickerId));
}
check('ukendt/tom → comfort', () => {
    assert.strictEqual(modes.pickerIdForGv(''), 'comfort');
    assert.strictEqual(modes.pickerIdForGv(null), 'comfort');
    assert.strictEqual(modes.pickerIdForGv('abc'), 'comfort');
});

console.log('\nRundtur Homey → LVI → Homey:');
for (const pickerId of Object.keys(FACIT_WRITE)) {
    check(pickerId, () => assert.strictEqual(modes.pickerIdForGv(modes.SEMANTIC_TO_GV[pickerId]), pickerId));
}

console.log('\nSluk/program-hjælpere:');
check('isGvOff: kun 1 og 14', () => {
    for (const gv of ['1', '14', 1, ' 1 ']) assert.strictEqual(modes.isGvOff(gv), true, `gv=${gv}`);
    for (const gv of ['0', '2', '3', '4', '8', '11', 0]) assert.strictEqual(modes.isGvOff(gv), false, `gv=${gv}`);
});
check('isGvProgram: kun 8 og 11', () => {
    for (const gv of ['8', '11', 11]) assert.strictEqual(modes.isGvProgram(gv), true, `gv=${gv}`);
    for (const gv of ['0', '1', '2', '3', '4', '14']) assert.strictEqual(modes.isGvProgram(gv), false, `gv=${gv}`);
});

console.log('\nMåltemperatur-felt pr. tilstand:');
check('komfort → consigne_confort', () => assert.strictEqual(modes.GV_TO_CONSIGNE['0'], 'consigne_confort'));
check('frost (2) → consigne_hg', () => assert.strictEqual(modes.GV_TO_CONSIGNE['2'], 'consigne_hg'));
check('eco (3) → consigne_eco', () => assert.strictEqual(modes.GV_TO_CONSIGNE['3'], 'consigne_eco'));
check('boost (4) → consigne_boost', () => assert.strictEqual(modes.GV_TO_CONSIGNE['4'], 'consigne_boost'));

console.log('\nHomey picker-værdier (indeks følger heating_mode.json, ikke LVI-tal):');
const capability = require('../.homeycompose/capabilities/heating_mode.json');
check('picker-rækkefølge matcher heating_mode.json', () =>
    assert.deepStrictEqual(capability.values.map(v => v.id), modes.HEATING_MODE_PICKER_ORDER));
check('indeks 1 (tal og streng) → eco', () => {
    assert.strictEqual(modes.normalizeHeatingModePickerValue(1), 'eco');
    assert.strictEqual(modes.normalizeHeatingModePickerValue('1'), 'eco');
});
check('indeks 3 → frost', () => assert.strictEqual(modes.normalizeHeatingModePickerValue(3), 'frost'));
check('{ id: "eco" } og "ECO" → eco', () => {
    assert.strictEqual(modes.normalizeHeatingModePickerValue({ id: 'eco' }), 'eco');
    assert.strictEqual(modes.normalizeHeatingModePickerValue('ECO'), 'eco');
});
check('ukendt → null', () => assert.strictEqual(modes.normalizeHeatingModePickerValue('turbo'), null));

console.log(`\n${passed}/${passed + failed} bestået`);
process.exit(failed ? 1 : 0);
