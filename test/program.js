'use strict';

// Offline-test af lib/program.js: aktiv program-periode ud fra LVI's ugeskema (convert_program) og Homeys tidszone.
// Skemaet nedenfor er opdigtet, men har samme form som LVI's convert_program-svar.
// Kør: node test/program.js

const assert = require('assert');
const {
    activeProgramPeriod,
    periodFromGvMode,
    timeToMinutes,
    localTimeParts,
    PERIOD_TO_GV,
    PERIOD_TO_CONSIGNE,
} = require('../lib/program');

const TZ = 'Europe/Copenhagen';

function day(label, ...periods) {
    const nice = {};
    periods.forEach(([start, end, value], i) => { nice[i] = { start, end, value, left: 0, width: 0 }; });
    return { label, nice };
}

const weekday = [['00:00', '05:30', 'eco'], ['05:30', '07:15', 'comfort'], ['07:15', '16:00', 'eco'], ['16:00', '22:30', 'comfort'], ['22:30', '00:00', 'eco']];
const weekend = [['00:00', '07:30', 'eco'], ['07:30', '23:30', 'comfort'], ['23:30', '00:00', 'eco']];
const EXAMPLE = {
    0: { ...day('Dimanche', ...weekend), nowday: '2', nowleft: 240 },
    1: day('Lundi', ...weekday),
    2: day('Mardi', ...weekday),
    3: day('Mercredi', ...weekday),
    4: day('Jeudi', ...weekday),
    5: day('Vendredi', ...weekday),
    6: day('Samedi', ...weekend),
};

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

/** Dansk lokal tid → Date. Oktober 2026: sommertid (UTC+2) til og med lør. 24/10, vintertid (UTC+1) fra søn. 25/10. */
function dk(iso, offset) {
    return new Date(`${iso}:00${offset}`);
}

console.log('\nTidszone og ugedag:');
check('tirsdag 27/10 20:48 i København → ugedag 2, 20:48', () => {
    assert.deepStrictEqual(localTimeParts(dk('2026-10-27T20:48', '+01:00'), TZ), { weekday: 2, minutes: 20 * 60 + 48 });
});
check('samme øjeblik i UTC er 19:48', () => {
    assert.deepStrictEqual(localTimeParts(dk('2026-10-27T20:48', '+01:00'), 'UTC'), { weekday: 2, minutes: 19 * 60 + 48 });
});
check('søndag 00:30 dansk tid er lørdag i UTC', () => {
    assert.strictEqual(localTimeParts(dk('2026-10-25T00:30', '+02:00'), 'UTC').weekday, 6);
    assert.strictEqual(localTimeParts(dk('2026-10-25T00:30', '+02:00'), TZ).weekday, 0);
});
check('timeToMinutes', () => {
    assert.strictEqual(timeToMinutes('07:45'), 465);
    assert.strictEqual(timeToMinutes('00:00'), 0);
    assert.strictEqual(timeToMinutes('x'), null);
});

console.log('\nEksempelskema, hverdag (tirsdag 27/10, vintertid):');
const tue = t => activeProgramPeriod(EXAMPLE, dk(`2026-10-27T${t}`, '+01:00'), TZ);
check('20:48 → comfort', () => assert.strictEqual(tue('20:48'), 'comfort'));
check('03:00 → eco', () => assert.strictEqual(tue('03:00'), 'eco'));
check('05:29 → eco', () => assert.strictEqual(tue('05:29'), 'eco'));
check('05:30 (start) → comfort', () => assert.strictEqual(tue('05:30'), 'comfort'));
check('07:14 → comfort', () => assert.strictEqual(tue('07:14'), 'comfort'));
check('07:15 (slut) → eco', () => assert.strictEqual(tue('07:15'), 'eco'));
check('12:00 → eco', () => assert.strictEqual(tue('12:00'), 'eco'));
check('16:00 → comfort', () => assert.strictEqual(tue('16:00'), 'comfort'));
check('22:29 → comfort', () => assert.strictEqual(tue('22:29'), 'comfort'));
check('22:30 → eco', () => assert.strictEqual(tue('22:30'), 'eco'));
check('23:59 → eco', () => assert.strictEqual(tue('23:59'), 'eco'));

console.log('\nWeekend og dagsskift:');
check('søndag 25/10 07:00 → eco (weekend starter 07:30)', () => {
    assert.strictEqual(activeProgramPeriod(EXAMPLE, dk('2026-10-25T07:00', '+01:00'), TZ), 'eco');
});
check('søndag 25/10 08:30 → comfort', () => {
    assert.strictEqual(activeProgramPeriod(EXAMPLE, dk('2026-10-25T08:30', '+01:00'), TZ), 'comfort');
});
check('mandag 26/10 07:00 → comfort (hverdag)', () => {
    assert.strictEqual(activeProgramPeriod(EXAMPLE, dk('2026-10-26T07:00', '+01:00'), TZ), 'comfort');
});
check('lørdag 24/10 07:00 sommertid → eco (weekend)', () => {
    assert.strictEqual(activeProgramPeriod(EXAMPLE, dk('2026-10-24T07:00', '+02:00'), TZ), 'eco');
});
check('samme øjeblik som tirsdag 06:20 dansk tid er 05:20 i UTC → eco', () => {
    assert.strictEqual(activeProgramPeriod(EXAMPLE, dk('2026-10-27T06:20', '+01:00'), 'UTC'), 'eco');
    assert.strictEqual(activeProgramPeriod(EXAMPLE, dk('2026-10-27T06:20', '+01:00'), TZ), 'comfort');
});

console.log('\nSærtilfælde:');
const single = (...periods) => ({ 2: day('Mardi', ...periods) });
const at = (prog, t) => activeProgramPeriod(prog, dk(`2026-10-27T${t}`, '+01:00'), TZ);
check('komfort til midnat (slut 00:00) → comfort kl. 23:30', () => {
    assert.strictEqual(at(single(['00:00', '18:00', 'eco'], ['18:00', '00:00', 'comfort']), '23:30'), 'comfort');
});
check('dag uden komfort → eco', () => assert.strictEqual(at(single(['00:00', '00:00', 'eco']), '12:00'), 'eco'));
check('start = slut på comfort → comfort hele dagen (som webappen)', () => {
    assert.strictEqual(at(single(['00:00', '00:00', 'comfort']), '03:00'), 'comfort');
});
check('booster-periode → booster', () => {
    assert.strictEqual(at(single(['00:00', '10:00', 'eco'], ['10:00', '11:00', 'booster'], ['11:00', '00:00', 'eco']), '10:30'), 'booster');
});
check('nice som array virker også', () => {
    assert.strictEqual(at({ 2: { nice: [{ start: '10:00', end: '12:00', value: 'comfort' }] } }, '11:00'), 'comfort');
});
check('dagen mangler i skemaet → null', () => assert.strictEqual(at({ 3: day('Mercredi', ...weekday) }, '12:00'), null));
check('intet skema → null', () => assert.strictEqual(activeProgramPeriod(null, new Date(), TZ), null));
check('ugyldige tider springes over', () => assert.strictEqual(at(single(['x', '12:00', 'comfort']), '11:00'), 'eco'));

console.log('\nPeriode ↔ LVI-tal og felter:');
check('comfort → gv 8 + consigne_confort', () => {
    assert.strictEqual(PERIOD_TO_GV.comfort, '8');
    assert.strictEqual(PERIOD_TO_CONSIGNE.comfort, 'consigne_confort');
});
check('eco → gv 11 + consigne_eco', () => {
    assert.strictEqual(PERIOD_TO_GV.eco, '11');
    assert.strictEqual(PERIOD_TO_CONSIGNE.eco, 'consigne_eco');
});
check('booster → gv 16 + consigne_boost', () => {
    assert.strictEqual(PERIOD_TO_GV.booster, '16');
    assert.strictEqual(PERIOD_TO_CONSIGNE.booster, 'consigne_boost');
});
check('gv_mode fra read → periode (reserve)', () => {
    assert.strictEqual(periodFromGvMode('8'), 'comfort');
    assert.strictEqual(periodFromGvMode(11), 'eco');
    assert.strictEqual(periodFromGvMode('16'), 'booster');
    assert.strictEqual(periodFromGvMode('0'), null);
    assert.strictEqual(periodFromGvMode(undefined), null);
});

console.log(`\n${passed}/${passed + failed} bestået`);
process.exit(failed ? 1 : 0);
