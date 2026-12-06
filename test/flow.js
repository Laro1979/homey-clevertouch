'use strict';

// Offline-test af A5 (lib/flow-cards.js + drivers/yali-digital/driver.flow.compose.json).
// Bruger en falsk Homey-flow-manager og en falsk enhed – ingen Homey og intet netværk.
// Kør: node test/flow.js

const assert = require('assert');
const path = require('path');
const fs = require('fs');

const flow = require('../lib/flow-cards');
const boostHang = require('../lib/boost-hang');

const compose = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'drivers', 'yali-digital', 'driver.flow.compose.json'), 'utf8'));

// --- Falsk Homey ---------------------------------------------------------------

function makeFlowManager() {
    const cards = { trigger: {}, condition: {}, action: {} };
    const card = (kind, id) => {
        if (!cards[kind][id]) {
            cards[kind][id] = {
                id,
                listener: null,
                registerRunListener(fn) { this.listener = fn; return this; },
            };
        }
        return cards[kind][id];
    };
    return {
        cards,
        getDeviceTriggerCard: (id) => card('trigger', id),
        getConditionCard: (id) => card('condition', id),
        getActionCard: (id) => card('action', id),
    };
}

/**
 * Falsk enhed. store deles mellem instanser for at simulere genstart af appen.
 * setHeatingMode/setBoostSeconds opfører sig som i device.js (sætter heating_mode lokalt).
 */
function makeDevice({ store = new Map(), mode = 'comfort', heating = false } = {}) {
    const caps = new Map([['heating_mode', mode], ['heating_state', heating]]);
    const calls = [];
    return {
        store,
        calls,
        getCapabilityValue: (k) => caps.get(k),
        setCapabilityValue: async (k, v) => { caps.set(k, v); },
        getStoreValue: (k) => (store.has(k) ? JSON.parse(store.get(k)) : null),
        setStoreValue: async (k, v) => { store.set(k, JSON.stringify(v)); },
        unsetStoreValue: async (k) => { store.delete(k); },
        async setHeatingMode(m) { calls.push(['setHeatingMode', m]); caps.set('heating_mode', m); },
        async setBoostSeconds(s) { calls.push(['setBoostSeconds', s]); if (s > 0) caps.set('heating_mode', 'boost'); },
    };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const MIN = 60 * 1000;

// --- Manifest -------------------------------------------------------------------

test('alle kort har dansk og engelsk tekst', () => {
    const all = [...compose.triggers, ...compose.conditions, ...compose.actions];
    assert.strictEqual(all.length, 12); // 6 triggere, 3 betingelser, 3 handlinger
    const check = (obj, where) => {
        assert.ok(obj && obj.en && obj.da, `mangler en/da: ${where}`);
    };
    for (const c of all) {
        check(c.title, `${c.id}.title`);
        if (c.titleFormatted) check(c.titleFormatted, `${c.id}.titleFormatted`);
        if (c.hint) check(c.hint, `${c.id}.hint`);
        for (const a of c.args || []) {
            check(a.title, `${c.id}.args.${a.name}.title`);
            assert.ok(c.titleFormatted && c.titleFormatted.en.includes(`[[${a.name}]]`), `${c.id}: titleFormatted mangler [[${a.name}]]`);
            for (const v of a.values || []) check(v.label, `${c.id}.${a.name}.${v.id}`);
        }
        for (const t of c.tokens || []) check(t.title, `${c.id}.tokens.${t.name}`);
    }
});

test('alle betingelser og handlinger har en run listener, og alle id\'er findes i manifestet', () => {
    const fm = makeFlowManager();
    flow.registerFlowCards(fm);
    const ids = (list) => list.map((c) => c.id).sort();
    assert.deepStrictEqual(Object.keys(fm.cards.condition).sort(), ids(compose.conditions));
    assert.deepStrictEqual(Object.keys(fm.cards.action).sort(), ids(compose.actions));
    for (const kind of ['condition', 'action', 'trigger']) {
        for (const c of Object.values(fm.cards[kind])) {
            assert.strictEqual(typeof c.listener, 'function', `${kind} ${c.id}`);
        }
    }
    // Triggere, som device.js udløser, skal findes i manifestet
    const triggerIds = ids(compose.triggers);
    for (const id of ['heating_mode_changed', 'heating_mode_changed_to', 'boost_started', 'boost_ended', 'heating_started', 'heating_stopped']) {
        assert.ok(triggerIds.includes(id), id);
    }
});

test('"Sæt tilstand" tilbyder ikke boost; trigger og betingelse har alle 6 tilstande', () => {
    const values = (id, list) => list.find((c) => c.id === id).args[0].values.map((v) => v.id).sort();
    assert.deepStrictEqual(values('set_heating_mode', compose.actions), [...flow.RESTORABLE_MODES].sort());
    const six = ['boost', 'comfort', 'eco', 'frost', 'off', 'program'];
    assert.deepStrictEqual(values('heating_mode_changed_to', compose.triggers), six);
    assert.deepStrictEqual(values('heating_mode_is', compose.conditions), six);
});

// --- Triggere fra pollingen -----------------------------------------------------------

const st = (mode, heating = false, boostRemaining = 0) => ({ mode, heating, boostRemaining });

test('første poll efter start og uændret status udløser intet', () => {
    assert.deepStrictEqual(flow.detectFlowEvents(null, st('comfort', true)), []);
    assert.deepStrictEqual(flow.detectFlowEvents(st('comfort', true), st('comfort', true)), []);
});

test('tilstandsskift: "ændrede sig" med dansk token og "ændrede sig til"', () => {
    const ev = flow.detectFlowEvents(st('comfort'), st('eco'), 'da');
    assert.deepStrictEqual(ev.map((e) => e.card), ['heating_mode_changed', 'heating_mode_changed_to']);
    assert.strictEqual(ev[0].tokens.mode, 'Økonomi');
    assert.deepStrictEqual(ev[1].state, { mode: 'eco' });
    assert.strictEqual(flow.detectFlowEvents(st('comfort'), st('eco'), 'en')[0].tokens.mode, 'Eco');
});

test('boost startede (med resterende minutter) og boost sluttede', () => {
    const start = flow.detectFlowEvents(st('comfort'), st('boost', true, 90));
    assert.deepStrictEqual(start.map((e) => e.card),
        ['heating_mode_changed', 'heating_mode_changed_to', 'boost_started', 'heating_started']);
    assert.strictEqual(start.find((e) => e.card === 'boost_started').tokens.remaining_minutes, 90);
    const end = flow.detectFlowEvents(st('boost', true, 1), st('comfort', true));
    assert.ok(end.some((e) => e.card === 'boost_ended'));
    assert.ok(!end.some((e) => e.card === 'boost_started'));
});

test('varmer op: begyndte og holdt op', () => {
    assert.deepStrictEqual(flow.detectFlowEvents(st('comfort', false), st('comfort', true)).map((e) => e.card), ['heating_started']);
    assert.deepStrictEqual(flow.detectFlowEvents(st('comfort', true), st('comfort', false)).map((e) => e.card), ['heating_stopped']);
});

test('"ændrede sig til [tilstand]" matcher kun den valgte tilstand', async () => {
    const fm = makeFlowManager();
    flow.registerFlowCards(fm);
    const run = fm.cards.trigger.heating_mode_changed_to.listener;
    assert.strictEqual(await run({ mode: 'eco' }, { mode: 'eco' }), true);
    assert.strictEqual(await run({ mode: 'frost' }, { mode: 'eco' }), false);
});

// --- Betingelser -----------------------------------------------------------------

test('betingelser: tilstand er, boost er aktivt, varmer op', async () => {
    const fm = makeFlowManager();
    flow.registerFlowCards(fm);
    const c = fm.cards.condition;
    const eco = makeDevice({ mode: 'eco', heating: true });
    const boost = makeDevice({ mode: 'boost' });
    assert.strictEqual(await c.heating_mode_is.listener({ device: eco, mode: 'eco' }), true);
    assert.strictEqual(await c.heating_mode_is.listener({ device: eco, mode: 'comfort' }), false);
    assert.strictEqual(await c.boost_is_active.listener({ device: boost }), true);
    assert.strictEqual(await c.boost_is_active.listener({ device: eco }), false);
    assert.strictEqual(await c.is_heating.listener({ device: eco }), true);
    assert.strictEqual(await c.is_heating.listener({ device: boost }), false);
});

// --- Handlinger -------------------------------------------------------------------

test('"Sæt tilstand" kalder enheden; boost afvises', async () => {
    const fm = makeFlowManager();
    flow.registerFlowCards(fm);
    const dev = makeDevice();
    await fm.cards.action.set_heating_mode.listener({ device: dev, mode: 'frost' });
    assert.deepStrictEqual(dev.calls, [['setHeatingMode', 'frost']]);
    await assert.rejects(fm.cards.action.set_heating_mode.listener({ device: dev, mode: 'boost' }));
});

test('timer → sekunder: trin af 0,25, afgrænset til 43 d 23 t 59 min', () => {
    assert.strictEqual(flow.hoursToBoostSeconds(0.25), 900);
    assert.strictEqual(flow.hoursToBoostSeconds(1.5), 5400);
    assert.strictEqual(flow.hoursToBoostSeconds(0.3), 900);
    assert.strictEqual(flow.hoursToBoostSeconds(1055.75), 1055.75 * 3600);
    assert.strictEqual(flow.hoursToBoostSeconds(5000), flow.BOOST_MAX_SECONDS);
    assert.throws(() => flow.hoursToBoostSeconds(0));
    assert.throws(() => flow.hoursToBoostSeconds('abc'));
});

/** Pollingen gemmer tilstanden før boost løbende (lib/boost-hang.js, A2d) — simulér én poll */
function pollSeen(dev, pickerId, now = Date.now()) {
    const r = boostHang.evaluatePoll(dev.getStoreValue(boostHang.STORE_KEY),
        { isBoost: pickerId === 'boost', timeBoost: 3600, pickerId, waiting: false }, now);
    dev.store.set(boostHang.STORE_KEY, JSON.stringify(r.state));
}

test('"Start boost" starter boost; "Stop boost" vender tilbage til tilstanden, pollingen så før boostet', async () => {
    const fm = makeFlowManager();
    flow.registerFlowCards(fm);
    const dev = makeDevice({ mode: 'eco' });
    pollSeen(dev, 'eco');
    await fm.cards.action.start_boost.listener({ device: dev, hours: 1.5 });
    assert.deepStrictEqual(dev.calls, [['setBoostSeconds', 5400]]);
    pollSeen(dev, 'boost');
    await fm.cards.action.stop_boost.listener({ device: dev });
    assert.deepStrictEqual(dev.calls[1], ['setHeatingMode', 'eco']);
});

test('"Stop boost" efter simuleret genstart midt i et boost: gemt tilstand bruges', async () => {
    const store = new Map();
    const before = makeDevice({ store, mode: 'frost' });
    pollSeen(before, 'frost');
    await flow.startBoost(before, 2);
    // Genstart: ny enhed, samme store; pollingen har sat heating_mode = boost
    const after = makeDevice({ store, mode: 'boost' });
    pollSeen(after, 'boost');
    assert.strictEqual(await flow.stopBoost(after), 'frost');
    assert.deepStrictEqual(after.calls, [['setHeatingMode', 'frost']]);
});

test('boost startet fra CleverTouch: "Stop boost" vender også tilbage til tilstanden før boostet', async () => {
    const dev = makeDevice({ mode: 'program' });
    pollSeen(dev, 'program');
    await dev.setCapabilityValue('heating_mode', 'boost');
    pollSeen(dev, 'boost');
    assert.strictEqual(await flow.stopBoost(dev), 'program');
});

test('ingen gemt tilstand (fx lige efter installation): "Stop boost" giver komfort', async () => {
    const dev = makeDevice({ mode: 'boost' });
    assert.strictEqual(await flow.stopBoost(dev), 'comfort');
    assert.deepStrictEqual(dev.calls, [['setHeatingMode', 'comfort']]);
});

test('forlænget boost bevarer den oprindelige tilstand', async () => {
    const dev = makeDevice({ mode: 'eco' });
    pollSeen(dev, 'eco');
    await flow.startBoost(dev, 1);
    pollSeen(dev, 'boost');
    await flow.startBoost(dev, 3);
    pollSeen(dev, 'boost');
    assert.strictEqual(await flow.stopBoost(dev), 'eco');
});

test('"Stop boost" uden aktivt boost gør intet', async () => {
    const dev = makeDevice({ mode: 'eco' });
    assert.strictEqual(await flow.stopBoost(dev), null);
    assert.deepStrictEqual(dev.calls, []);
});

// --- Kør ---------------------------------------------------------------------

(async () => {
    let failed = 0;
    for (const t of tests) {
        try {
            await t.fn();
            console.log(`✓ ${t.name}`);
        } catch (e) {
            failed++;
            console.log(`✗ ${t.name}\n    ${e.message}`);
        }
    }
    console.log(`\n${tests.length - failed}/${tests.length} bestået`);
    process.exit(failed ? 1 : 0);
})();
