'use strict';

// Offline-test af parring uden kopi af kontoen i enhedens store (A7).
// Falsk LVI (node-fetch) og falsk Homey; kalder aldrig det rigtige E3/Keycloak.
// Kør: node test/pairing.js

const assert = require('assert');
const path = require('path');
const Module = require('module');

// --- Falsk LVI -----------------------------------------------------------------
const calls = { password: 0, refresh: 0 };
let seq = 0;
function response(status, body, headers = {}) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: (name) => headers[name.toLowerCase()] || null },
        text: async () => text,
        json: async () => JSON.parse(text),
    };
}
async function fakeFetch(url, options = {}) {
    if (url.endsWith('/openid-connect/token')) {
        const grant = new URLSearchParams(options.body).get('grant_type');
        calls[grant === 'password' ? 'password' : 'refresh']++;
        seq++;
        return response(200, { access_token: `access-${seq}`, refresh_token: `refresh-${seq}`, expires_in: 300, refresh_expires_in: 1800 });
    }
    if (url.includes('/3p-cookies/')) {
        return response(200, '<html></html>', { 'set-cookie': 'KC=fake' });
    }
    if (url.endsWith('/user/auth')) {
        return response(200, { code: { code: '8' } });
    }
    throw new Error(`Uventet netværkskald i test: ${url}`);
}
const libDir = path.join(__dirname, '..', 'lib');
require.cache[require.resolve('node-fetch', { paths: [libDir] })] = { id: 'node-fetch', loaded: true, exports: fakeFetch };

// --- Falsk Homey-modul -----------------------------------------------------------
class FakeDriver {
    log() {}
    error() {}
}
class FakeDevice {
    constructor(dataId, store) {
        this._data = { id: dataId };
        this._store = { ...store };
        this._caps = {};
        this._available = true;
        this.unavailableMessage = null;
    }
    log() {}
    error() {}
    getData() { return this._data; }
    getStoreValue(k) { return this._store[k]; }
    async setStoreValue(k, v) { this._store[k] = v; }
    getSetting() { return null; }
    async setSettings() {}
    hasCapability() { return true; }
    async addCapability() {}
    async removeCapability() {}
    registerCapabilityListener() {}
    getCapabilityValue(c) { return this._caps[c]; }
    async setCapabilityValue(c, v) { this._caps[c] = v; }
    getAvailable() { return this._available; }
    async setAvailable() { this._available = true; this.unavailableMessage = null; }
    async setUnavailable(msg) { this._available = false; this.unavailableMessage = msg; }
}
const origLoad = Module._load;
Module._load = function (req, ...rest) {
    if (req === 'homey') {
        return { Driver: FakeDriver, Device: FakeDevice };
    }
    return origLoad.call(this, req, ...rest);
};

const E3Api = require('../lib/e3api');
const SessionManager = require('../lib/session-manager');
const { SharedPoller } = require('../lib/shared-poller');
const Driver = require('../drivers/yali-digital/driver');
const Device = require('../drivers/yali-digital/device');

// --- Hjælpere -------------------------------------------------------------------
let now = Date.parse('2026-12-06T22:00:00Z');
const MIN = 60 * 1000;
const quiet = () => {};

function makeSettings() {
    const store = new Map();
    return {
        get: (k) => (store.has(k) ? JSON.parse(store.get(k)) : null),
        set: (k, v) => store.set(k, JSON.stringify(v)),
        _store: store,
    };
}

/** En app-start: ny E3Api + SessionManager oven på de samme app-indstillinger (genstart/opdatering) */
function startApp(settings) {
    const api = new E3Api({ log: quiet, error: quiet, now: () => now });
    api.userRead = async () => ({});
    api._discoverSmarthomeIds = async () => ['sh-1'];
    api.getDevices = async () => [
        { id_device: 'C001-000', zone_label: 'Zone A' },
        { id_device: 'C002-001', zone_label: 'Zone B' },
    ];
    const session = new SessionManager({ api, settings, log: quiet, error: quiet });
    session.restore();
    const app = {
        getApi: () => api,
        ensureSession: (fallback) => session.ensureSession(fallback),
        loginWithCredentials: (e, p) => session.loginWithCredentials(e, p),
    };
    return { api, session, app };
}

function pairSession() {
    const handlers = {};
    return { setHandler: (name, fn) => { handlers[name] = fn; }, handlers };
}

function makeDriver(app) {
    const d = new Driver();
    d.homey = { app, __: (k) => k, flow: {} };
    return d;
}

function makeDevice(app, dataId, store) {
    const d = new Device(dataId, store);
    d.homey = {
        app,
        __: (k) => k,
        flow: { getDeviceTriggerCard: () => ({ trigger: async () => {} }) },
        i18n: { getLanguage: () => 'da' },
        clock: { getTimezone: () => 'Europe/Copenhagen' },
        setTimeout: () => 0,
    };
    d.initializeInsights = async () => {};
    return d;
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// --- Tests --------------------------------------------------------------------------
test('login i parringen gemmer kontoen i app-indstillingerne, også uden at tilføje enheder', async () => {
    const settings = makeSettings();
    const { app } = startApp(settings);
    const ps = pairSession();
    await makeDriver(app).onPair(ps);
    assert.strictEqual(await ps.handlers.login_credentials({ username: 'test@example.com', password: 'hemmelig' }), true);
    // list_devices kaldes aldrig (fx alle enheder er allerede tilføjet)
    assert.deepStrictEqual(settings.get(SessionManager.ACCOUNT_KEY), { email: 'test@example.com', password: 'hemmelig' });
    assert.ok(settings.get('session'), 'session gemt');
});

test('nye enheder får kun deviceId i store (ingen e-mail eller adgangskode)', async () => {
    const settings = makeSettings();
    const { app } = startApp(settings);
    const ps = pairSession();
    await makeDriver(app).onPair(ps);
    await ps.handlers.login_credentials({ username: 'test@example.com', password: 'hemmelig' });
    const list = await ps.handlers.list_devices();
    assert.strictEqual(list.length, 2);
    for (const dev of list) {
        assert.deepStrictEqual(Object.keys(dev.store), ['deviceId']);
        assert.strictEqual(dev.store.deviceId, dev.data.id);
        assert.ok(!JSON.stringify(dev).includes('hemmelig'));
    }
});

test('efter genstart/opdatering: ny app-instans finder kontoen og sessionen kun i app-indstillingerne', async () => {
    const settings = makeSettings();
    await startApp(settings).session.loginWithCredentials('test@example.com', 'hemmelig');
    calls.password = 0;
    calls.refresh = 0;
    // Genstart inden for access tokens levetid: intet login
    let { app } = startApp(settings);
    const dev = makeDevice(app, 'C001-000', { deviceId: 'C001-000' });
    await dev._ensureSession();
    assert.strictEqual(calls.password, 0);
    // Opdatering 20 min senere: refresh token, stadig ingen adgangskode fra store
    now += 20 * MIN;
    ({ app } = startApp(settings));
    await makeDevice(app, 'C001-000', { deviceId: 'C001-000' })._ensureSession();
    assert.strictEqual(calls.refresh, 1);
    assert.strictEqual(calls.password, 0);
    // Efter refresh tokens udløb: password-grant med adgangskoden fra app-indstillingerne
    now += 60 * MIN;
    ({ app } = startApp(settings));
    await makeDevice(app, 'C001-000', { deviceId: 'C001-000' })._ensureSession();
    assert.strictEqual(calls.password, 1);
});

test('uden konto i app-indstillingerne: fejl NO_ACCOUNT, enheden utilgængelig med besked', async () => {
    const settings = makeSettings();
    const { app } = startApp(settings);
    await assert.rejects(() => app.ensureSession(), (e) => e.code === SessionManager.NO_ACCOUNT);
    const poller = { register() {}, unregister() {}, refresh: async () => {} };
    app.poller = poller;
    const dev = makeDevice(app, 'C001-000', { deviceId: 'C001-000' });
    await dev.onInit();
    assert.strictEqual(dev.getAvailable(), false);
    assert.strictEqual(dev.unavailableMessage, 'device.login_required');
    assert.strictEqual(settings.get(SessionManager.ACCOUNT_KEY), null, 'ingen konto opfundet');
});

test('eksisterende enhed med kopi i store (før A3b) flytter stadig kontoen til app-indstillingerne', async () => {
    const settings = makeSettings();
    const { app } = startApp(settings);
    await makeDevice(app, 'C001-000', { deviceId: 'C001-000', email: 'old@example.com', password: 'gammel' })._ensureSession();
    assert.deepStrictEqual(settings.get(SessionManager.ACCOUNT_KEY), { email: 'old@example.com', password: 'gammel' });
});

test('to Homey-enheder for samme radiator får begge opdateringer fra den fælles læsning', async () => {
    const settings = makeSettings();
    const { app, session } = startApp(settings);
    await session.loginWithCredentials('test@example.com', 'hemmelig');
    app.poller = new SharedPoller({
        fetch: async () => ({ code: { code: '8', key: 'OK' }, data: { devices: [{ id_device: 'C005-004', gv_mode: '0' }] } }),
        setTimeout: () => 0,
        clearTimeout: () => {},
    });
    const seen = [];
    const a = makeDevice(app, 'C005-004', { deviceId: 'C005-004' });
    const b = makeDevice(app, 'C005-004#test', { deviceId: 'C005-004' });
    for (const d of [a, b]) {
        d._applySmarthomeResponse = async () => { seen.push(d.getData().id); };
        await d.onInit();
    }
    assert.notStrictEqual(a._pollerKey(), b._pollerKey());
    seen.length = 0;
    await app.poller.refresh();
    assert.deepStrictEqual(seen.sort(), ['C005-004', 'C005-004#test']);
});

(async () => {
    let passed = 0;
    let failed = 0;
    console.log('Parring uden kopi af kontoen (A7):');
    for (const t of tests) {
        try {
            await t.fn();
            passed += 1;
            console.log(`  OK    ${t.name}`);
        } catch (err) {
            failed += 1;
            console.log(`  FEJL  ${t.name}: ${err && err.stack ? err.stack.split('\n').slice(0, 3).join(' | ') : err}`);
        }
    }
    console.log(`\n${passed} bestået, ${failed} fejlet`);
    process.exit(failed ? 1 : 0);
})();
