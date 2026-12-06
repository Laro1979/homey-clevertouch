'use strict';

// Offline-test af sikker logning (lib/log-safe.js, A8) — kalder ikke LVI.
// Kør: node test/log-safe.js

const assert = require('assert');
const logSafe = require('../lib/log-safe');

// Opdigtet svar i samme form som smarthome/read (ingen rigtige data)
const fakeRead = {
    code: { code: '8', key: 'OK', value: 'OK' },
    data: {
        label: 'Hjem',
        latitude: '55.123456',
        longitude: '12.654321',
        smarthome_id: 'SMH-FAKE-1234',
        mac_address: 'AA:BB:CC:DD:EE:FF',
        users: [{ email: 'person@example.com', user_id: '987' }],
        devices: [{ id_device: 'C001-000', gv_mode: '3', nv_mode: '3', temperature_air: '716', consigne_eco: '644', smarthome_id: 'SMH-FAKE-1234' }],
        zones: [{ zone_label: 'Living room', devices: [{ id_device: 'C001-000' }] }],
    },
};
const SECRETS = ['person@example.com', 'SMH-FAKE-1234', 'AA:BB:CC:DD:EE:FF', '55.123456', '12.654321', '987'];
const leaks = (s) => SECRETS.filter(x => s.includes(x));

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('summary af smarthome/read: kode og antal enheder, ingen data', () => {
    const s = logSafe.summary(fakeRead);
    assert.strictEqual(s, 'code=8 OK enheder=1');
    assert.deepStrictEqual(leaks(s), []);
});

test('redact skjuler e-mail, placering, MAC, smarthome_id og user_id i dybden', () => {
    const s = JSON.stringify(logSafe.redact(fakeRead));
    assert.deepStrictEqual(leaks(s), []);
    assert.ok(s.includes('C001-000'), 'id_device bevares');
    assert.ok(s.includes('Living room'), 'zonenavn bevares');
});

test('redact ændrer ikke originalen', () => {
    logSafe.redact(fakeRead);
    assert.strictEqual(fakeRead.data.users[0].email, 'person@example.com');
});

test('formularparametre: query[smarthome_id], token og password skjules', () => {
    const params = { smarthome_id: 'SMH-FAKE-1234', 'query[id_device]': 'C001-000', 'query[smarthome_id]': 'SMH-FAKE-1234', token: 'abc.def', password: 'hemmelig', context: '1' };
    const r = logSafe.redact(params);
    assert.strictEqual(r.smarthome_id, logSafe.HIDDEN);
    assert.strictEqual(r['query[smarthome_id]'], logSafe.HIDDEN);
    assert.strictEqual(r.token, logSafe.HIDDEN);
    assert.strictEqual(r.password, logSafe.HIDDEN);
    assert.strictEqual(r['query[id_device]'], 'C001-000');
    assert.strictEqual(r.context, '1');
});

test('e-mailadresser i fri tekst skjules', () => {
    assert.strictEqual(logSafe.redact('login for person@example.com fejlede'), `login for ${logSafe.HIDDEN} fejlede`);
});

test('HTTP-headere: set-cookie skjules', () => {
    const r = logSafe.redact({ 'set-cookie': ['sid=hemmelig'], 'content-type': ['application/json'] });
    assert.strictEqual(r['set-cookie'], logSafe.HIDDEN);
    assert.deepStrictEqual(r['content-type'], ['application/json']);
});

test('summary af token-svar og fejl', () => {
    assert.strictEqual(logSafe.summary({ access_token: 'x.y.z', refresh_token: 'r' }), 'access_token=ja');
    assert.strictEqual(logSafe.summary({ code: { code: '7', key: 'ERR_DB' } }), 'code=7 ERR_DB');
    assert.strictEqual(logSafe.summary({ error: true, message: 'fejl for person@example.com' }), `error=fejl for ${logSafe.HIDDEN}`);
    assert.strictEqual(logSafe.summary(null), 'null');
});

test('deviceSummary: kun tilstand og temperaturer', () => {
    const s = logSafe.deviceSummary(fakeRead.data.devices[0]);
    assert.strictEqual(s, 'id_device=C001-000 gv_mode=3 nv_mode=3 temperature_air=716 consigne_eco=644');
    assert.deepStrictEqual(leaks(s), []);
});

let passed = 0;
let failed = 0;
console.log('Sikker logning (A8):');
for (const t of tests) {
    try {
        t.fn();
        passed += 1;
        console.log(`  OK    ${t.name}`);
    } catch (err) {
        failed += 1;
        console.log(`  FEJL  ${t.name}: ${err.message}`);
    }
}
console.log(`\n${passed} bestået, ${failed} fejlet`);
process.exit(failed ? 1 : 0);
