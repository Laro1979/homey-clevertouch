'use strict';

// Offline-test af skrivefunktionerne i lib/e3api.js — kalder ikke LVI.
// LVI's svar simuleres: ERR_DB (code 7) på smarthome/set og query/push skal give en fejl, aldrig "succes".
// Kør: node test/writes.js

const assert = require('assert');
const E3Api = require('../lib/e3api');

const OK_SET = { code: { code: '8', key: 'OK_SET', value: 'Insert / update success' }, data: {} };
const ERR_DB = { code: { code: '7', key: 'ERR_DB', value: 'Failure to connect to database' }, data: {} };
const ERR_OTHER = { code: { code: '6', key: 'ERR_PARAM', value: 'Bad parameter' }, data: {} };

/**
 * E3Api uden net: `responder(endpoint, params)` afgør svaret. Kald gemmes i api.calls.
 * Globale general_mode-kald fra setMode (uden id_device) svarer altid OK og tæller ikke med i deviceCalls.
 */
function makeApi(responder) {
    const api = new E3Api({ log: () => {}, error: () => {} });
    api.token = 'test-token';
    api.smarthomeId = 'SH1';
    api.calls = [];
    api._sleep = async () => {};
    api.makeRequest = async (endpoint, params) => {
        api.calls.push({ endpoint, params });
        const isGlobal = !params.id_device && !params['query[id_device]'];
        if (isGlobal) {
            return OK_SET;
        }
        const r = responder(endpoint, params);
        if (r instanceof Error) {
            throw r;
        }
        return r;
    };
    api.deviceCalls = () => api.calls.filter(c => c.params.id_device || c.params['query[id_device]']);
    return api;
}

const alwaysErrDb = () => ERR_DB;
const setFailsPushOk = endpoint => (endpoint === '/smarthome/set/' ? ERR_DB : OK_SET);

let passed = 0;
let failed = 0;

async function check(name, fn) {
    try {
        await fn();
        passed += 1;
        console.log(`  OK    ${name}`);
    } catch (err) {
        failed += 1;
        console.log(`  FEJL  ${name}: ${err.message}`);
    }
}

const ROW = { consigne_confort: '707', consigne_eco: '662', consigne_boost: '599' };

/** Skriver via smarthome/set med query/push som reserve */
const WRITES = {
    'setMode(eco)': api => api.setMode('DEV1', '3'),
    'setProgram(comfort)': api => api.setProgram('DEV1', 'comfort', ROW),
    'setSmarthomeConsigne(eco 20 °C)': api => api.setSmarthomeConsigne('DEV1', 'consigne_eco', 680, '3', '3'),
};

/** Skriver kun via query/push, som CleverTouch-webappen */
const PUSH_ONLY = {
    'setBoost(3600)': api => api.setBoost('DEV1', 3600, '599'),
    'stopBoost': api => api.stopBoost('DEV1'),
};

(async () => {
    console.log('\nERR_DB på både smarthome/set og query/push → fejl:');
    for (const [name, call] of Object.entries(WRITES)) {
        await check(name, async () => {
            const api = makeApi(alwaysErrDb);
            await assert.rejects(() => call(api), /ERR_DB/);
            const endpoints = api.deviceCalls().map(c => c.endpoint);
            assert.deepStrictEqual(endpoints, ['/smarthome/set/', '/query/push/', '/query/push/'], 'set + push + ét genforsøg');
        });
    }

    console.log('\nAnden LVI-fejl på smarthome/set og ERR_DB på query/push → fejl:');
    for (const [name, call] of Object.entries(WRITES)) {
        await check(name, async () => {
            const api = makeApi(endpoint => (endpoint === '/smarthome/set/' ? ERR_OTHER : ERR_DB));
            await assert.rejects(() => call(api), /ERR_PARAM/);
        });
    }

    console.log('\nNetværksfejl → fejl:');
    for (const [name, call] of Object.entries(WRITES)) {
        await check(name, async () => {
            const api = makeApi(() => new Error('socket hang up'));
            await assert.rejects(() => call(api), /socket hang up/);
        });
    }

    console.log('\nsmarthome/set fejler, query/push OK → succes via reservevejen:');
    for (const [name, call] of Object.entries(WRITES)) {
        await check(name, async () => {
            const api = makeApi(setFailsPushOk);
            const r = await call(api);
            assert.strictEqual(r.code.key, 'OK_SET');
            assert.deepStrictEqual(api.deviceCalls().map(c => c.endpoint), ['/smarthome/set/', '/query/push/']);
        });
    }

    console.log('\nsmarthome/set OK → ingen query/push:');
    for (const [name, call] of Object.entries(WRITES)) {
        await check(name, async () => {
            const api = makeApi(() => OK_SET);
            await call(api);
            assert.deepStrictEqual(api.deviceCalls().map(c => c.endpoint), ['/smarthome/set/']);
        });
    }

    console.log('\nKun query/push (som webappen):');
    for (const [name, call] of Object.entries(PUSH_ONLY)) {
        await check(`${name}: OK → ét query/push, ingen smarthome/set`, async () => {
            const api = makeApi(() => OK_SET);
            await call(api);
            assert.deepStrictEqual(api.deviceCalls().map(c => c.endpoint), ['/query/push/']);
        });
        await check(`${name}: ERR_DB → fejl efter ét genforsøg`, async () => {
            const api = makeApi(alwaysErrDb);
            await assert.rejects(() => call(api), /ERR_DB/);
            assert.deepStrictEqual(api.deviceCalls().map(c => c.endpoint), ['/query/push/', '/query/push/']);
        });
        await check(`${name}: ERR_DB, derefter OK → succes`, async () => {
            let n = 0;
            const api = makeApi(() => (n++ === 0 ? ERR_DB : OK_SET));
            const r = await call(api);
            assert.strictEqual(r.code.key, 'OK_SET');
        });
        await check(`${name}: netværksfejl → fejl`, async () => {
            const api = makeApi(() => new Error('socket hang up'));
            await assert.rejects(() => call(api), /socket hang up/);
        });
    }

    /** Kun query[...]-felterne fra et query/push-kald */
    const queryFields = call => Object.fromEntries(Object.entries(call.params).filter(([k]) => k.startsWith('query[')));

    console.log('\nIndhold af kaldene:');
    await check('setBoost sender præcis webappens felter (goBoostTimer)', async () => {
        const api = makeApi(() => OK_SET);
        await api.setBoost('DEV1', 3600, '599');
        assert.deepStrictEqual(queryFields(api.deviceCalls()[0]), {
            'query[id_device]': 'DEV1',
            'query[time_boost]': '3600',
            'query[nv_mode]': '4',
            'query[gv_mode]': '4',
            'query[consigne_boost]': '599',
            'query[consigne_manuel]': '599',
        });
    });
    await check('stopBoost sender kun time_boost=0 (killBoostTimer)', async () => {
        const api = makeApi(() => OK_SET);
        await api.stopBoost('DEV1');
        assert.deepStrictEqual(queryFields(api.deviceCalls()[0]), { 'query[id_device]': 'DEV1', 'query[time_boost]': '0' });
    });
    await check('setProgram(comfort) sender gv/nv=8 + consigne_manuel=consigne_confort', async () => {
        const api = makeApi(setFailsPushOk);
        await api.setProgram('DEV1', 'comfort', ROW);
        const [set, push] = api.deviceCalls();
        assert.strictEqual(set.params.gv_mode, '8');
        assert.strictEqual(set.params.nv_mode, '8');
        assert.strictEqual(set.params.consigne_manuel, '707');
        assert.strictEqual(push.params['query[gv_mode]'], '8');
        assert.strictEqual(push.params['query[nv_mode]'], '8');
        assert.strictEqual(push.params['query[consigne_manuel]'], '707');
    });
    await check('setProgram(eco) sender gv/nv=11 + consigne_manuel=consigne_eco', async () => {
        const api = makeApi(setFailsPushOk);
        await api.setProgram('DEV1', 'eco', ROW);
        const [, push] = api.deviceCalls();
        assert.strictEqual(push.params['query[gv_mode]'], '11');
        assert.strictEqual(push.params['query[nv_mode]'], '11');
        assert.strictEqual(push.params['query[consigne_manuel]'], '662');
    });
    await check('setSmarthomeConsigne i program sender consigne_manuel med (trin e)', async () => {
        const api = makeApi(setFailsPushOk);
        await api.setSmarthomeConsigne('DEV1', 'consigne_confort', 716, '8', '8', { consigne_manuel: 716 });
        const [, push] = api.deviceCalls();
        assert.strictEqual(push.params['query[consigne_confort]'], '716');
        assert.strictEqual(push.params['query[consigne_manuel]'], '716');
        assert.strictEqual(push.params['query[gv_mode]'], '8');
    });
    await check('setMode(frost) sender gv/nv=2', async () => {
        const api = makeApi(setFailsPushOk);
        await api.setMode('DEV1', '2');
        const [set, push] = api.deviceCalls();
        assert.strictEqual(set.params.gv_mode, '2');
        assert.strictEqual(set.params.nv_mode, '2');
        assert.strictEqual(push.params['query[gv_mode]'], '2');
    });
    await check('setSmarthomeConsigne sender consigne-feltet på begge veje', async () => {
        const api = makeApi(setFailsPushOk);
        await api.setSmarthomeConsigne('DEV1', 'consigne_eco', 680, '3', '3');
        const [set, push] = api.deviceCalls();
        assert.strictEqual(set.params.consigne_eco, '680');
        assert.strictEqual(push.params['query[consigne_eco]'], '680');
    });

    console.log('\nUgyldigt input → fejl uden kald til LVI:');
    await check('setMode med ukendt tilstand', async () => {
        const api = makeApi(() => OK_SET);
        await assert.rejects(() => api.setMode('DEV1', '7'), /Invalid mode/);
        assert.strictEqual(api.calls.length, 0);
    });
    await check('setMode(program/boost) afvises — brug setProgram/setBoost', async () => {
        const api = makeApi(() => OK_SET);
        await assert.rejects(() => api.setMode('DEV1', '11'), /setProgram/);
        await assert.rejects(() => api.setMode('DEV1', '4'), /setBoost/);
        assert.strictEqual(api.calls.length, 0);
    });
    await check('setBoost med negativ varighed', async () => {
        const api = makeApi(() => OK_SET);
        await assert.rejects(() => api.setBoost('DEV1', -5, '599'), /Ugyldig boost-varighed/);
        assert.strictEqual(api.calls.length, 0);
    });
    await check('setBoost under 180 s afvises (webappens minimum)', async () => {
        const api = makeApi(() => OK_SET);
        await assert.rejects(() => api.setBoost('DEV1', 179, '599'), /Ugyldig boost-varighed/);
        await api.setBoost('DEV1', 180, '599');
    });
    await check('setBoost over 43 d 23 t 59 min afvises', async () => {
        const api = makeApi(() => OK_SET);
        await assert.rejects(() => api.setBoost('DEV1', 43 * 86400 + 24 * 3600, '599'), /Ugyldig boost-varighed/);
    });
    await check('setBoost uden boost-temperatur afvises', async () => {
        const api = makeApi(() => OK_SET);
        await assert.rejects(() => api.setBoost('DEV1', 3600, undefined), /boost-temperatur mangler/);
        assert.strictEqual(api.calls.length, 0);
    });
    await check('setProgram med ukendt periode eller manglende temperatur afvises', async () => {
        const api = makeApi(() => OK_SET);
        await assert.rejects(() => api.setProgram('DEV1', 'night', ROW), /Ukendt program-periode/);
        await assert.rejects(() => api.setProgram('DEV1', 'eco', {}), /consigne_eco mangler/);
        assert.strictEqual(api.calls.length, 0);
    });

    console.log(`\n${passed}/${passed + failed} bestået`);
    process.exit(failed ? 1 : 0);
})();
