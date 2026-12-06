'use strict';

// Offline-test af A3 (lib/session-manager.js + session-delen af lib/e3api.js).
// node-fetch erstattes af en falsk LVI, så testen aldrig kalder det rigtige E3/Keycloak.
// Kør: node test/session.js

const assert = require('assert');
const path = require('path');

// --- Falsk LVI -------------------------------------------------------------

const calls = { password: 0, refresh: 0, read: 0, other: [] };
let refreshShouldFail = false;
let userAuthGivesSession = false;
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
        const body = new URLSearchParams(options.body);
        if (body.get('grant_type') === 'password') {
            calls.password++;
            seq++;
            return response(200, {
                access_token: `access-pw-${seq}`,
                refresh_token: `refresh-pw-${seq}`,
                expires_in: 300,
                refresh_expires_in: 1800,
            });
        }
        if (body.get('grant_type') === 'refresh_token') {
            calls.refresh++;
            if (refreshShouldFail) {
                return response(400, { error: 'invalid_grant', error_description: 'Token is not active' });
            }
            seq++;
            return response(200, {
                access_token: `access-rf-${seq}`,
                refresh_token: `refresh-rf-${seq}`,
                expires_in: 300,
                refresh_expires_in: 1800,
            });
        }
    }
    if (url.includes('/3p-cookies/')) {
        return response(200, '<html></html>', { 'set-cookie': 'KC=fake' });
    }
    if (url.endsWith('/user/auth')) {
        if (userAuthGivesSession) {
            seq++;
            return response(200, { code: { code: '1' }, data: { token: `e3-session-${seq}` } });
        }
        // Som ved ERR_DB: ingen E3-session → appen bruger OAuth JWT
        return response(200, { code: { code: '8' } });
    }
    if (url.endsWith('/smarthome/read/')) {
        // LVI afviser altid tokenet
        calls.read++;
        return response(401, 'Unauthorized');
    }
    calls.other.push(url);
    throw new Error(`Uventet netværkskald i test: ${url}`);
}

const libDir = path.join(__dirname, '..', 'lib');
require.cache[require.resolve('node-fetch', { paths: [libDir] })] = {
    id: 'node-fetch', loaded: true, exports: fakeFetch,
};

const E3Api = require('../lib/e3api');
const SessionManager = require('../lib/session-manager');

// --- Hjælpere ----------------------------------------------------------------

let now = Date.parse('2026-10-25T12:00:00Z');
const MIN = 60 * 1000;

function makeSettings() {
    const store = new Map();
    return {
        get: (k) => (store.has(k) ? JSON.parse(store.get(k)) : null),
        set: (k, v) => store.set(k, JSON.stringify(v)), // JSON som Homey: ingen delte objekter
        _store: store,
    };
}

/** Simulerer en app-start: ny E3Api + SessionManager oven på de samme indstillinger */
function startApp(settings) {
    const quiet = () => {};
    const api = new E3Api({ log: quiet, error: quiet, now: () => now });
    // Ikke under test – de kalder andre E3-endpoints
    api.userRead = async () => ({});
    api._discoverSmarthomeIds = async () => ['sh-1'];
    const session = new SessionManager({ api, settings, log: quiet, error: quiet });
    session.restore();
    return { api, session };
}

function resetCalls() {
    calls.password = 0;
    calls.refresh = 0;
    calls.read = 0;
    calls.other = [];
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const account = { email: 'test@example.com', password: 'hemmelig' };

// --- Tests -------------------------------------------------------------------

test('første start: login fra enhedens store flyttes til app-indstillinger, og der logges ind én gang', async () => {
    const settings = makeSettings();
    resetCalls();
    await startApp(settings).session.ensureSession(account);
    assert.strictEqual(calls.password, 1);
    assert.deepStrictEqual(settings.get('account'), account);
    const saved = settings.get('session');
    assert.strictEqual(saved.token, 'access-pw-1');
    assert.strictEqual(saved.refreshToken, 'refresh-pw-1');
    assert.strictEqual(saved.accessTokenExpiresAt, now + 5 * MIN);
    assert.strictEqual(saved.smarthomeId, 'sh-1');
});

test('genstart med gemt, gyldigt token: intet netværkskald', async () => {
    const settings = makeSettings();
    await startApp(settings).session.ensureSession(account);
    const savedToken = settings.get('session').token;
    resetCalls();
    now += 2 * MIN;
    const { api, session } = startApp(settings);
    assert.strictEqual(api.token, savedToken, 'token indlæst ved start');
    await session.ensureSession();
    assert.strictEqual(calls.password + calls.refresh, 0);
    assert.strictEqual(api.smarthomeId, 'sh-1');
});

test('udløbet access token: fornyes med refresh token, og den nye session gemmes', async () => {
    const settings = makeSettings();
    await startApp(settings).session.ensureSession(account);
    resetCalls();
    now += 10 * MIN; // access (5 min) udløbet, refresh (30 min) gyldigt
    const { api, session } = startApp(settings);
    await session.ensureSession();
    assert.strictEqual(calls.refresh, 1);
    assert.strictEqual(calls.password, 0);
    assert.ok(api.token.startsWith('access-rf-'));
    const saved = settings.get('session');
    assert.strictEqual(saved.token, api.token);
    assert.ok(saved.refreshToken.startsWith('refresh-rf-'), 'roteret refresh token gemt');
    assert.strictEqual(saved.accessTokenExpiresAt, now + 5 * MIN);

    // Næste genstart bruger det fornyede token uden netværk
    resetCalls();
    await startApp(settings).session.ensureSession();
    assert.strictEqual(calls.password + calls.refresh, 0);
});

test('token fornyes 1 min før udløb, ikke først ved en 401', async () => {
    const settings = makeSettings();
    await startApp(settings).session.ensureSession(account);
    resetCalls();
    now += 4.5 * MIN; // 30 s tilbage af access token
    await startApp(settings).session.ensureSession();
    assert.strictEqual(calls.refresh, 1);
});

test('både access og refresh token udløbet: nyt login med adgangskode', async () => {
    const settings = makeSettings();
    await startApp(settings).session.ensureSession(account);
    resetCalls();
    now += 2 * 60 * MIN;
    await startApp(settings).session.ensureSession();
    assert.strictEqual(calls.refresh, 0);
    assert.strictEqual(calls.password, 1);
});

test('refresh token afvist af LVI: falder tilbage til login med adgangskode', async () => {
    const settings = makeSettings();
    await startApp(settings).session.ensureSession(account);
    resetCalls();
    now += 10 * MIN;
    refreshShouldFail = true;
    try {
        const { api, session } = startApp(settings);
        await session.ensureSession();
        assert.strictEqual(calls.refresh, 1);
        assert.strictEqual(calls.password, 1);
        assert.strictEqual(settings.get('session').token, api.token);
    } finally {
        refreshShouldFail = false;
    }
});

test('5 samtidige enheder: ét login', async () => {
    const settings = makeSettings();
    resetCalls();
    const { session } = startApp(settings);
    await Promise.all([1, 2, 3, 4, 5].map(() => session.ensureSession(account)));
    assert.strictEqual(calls.password, 1);
});

test('parring med ny konto: gammel session genbruges ikke', async () => {
    const settings = makeSettings();
    await startApp(settings).session.ensureSession(account);
    resetCalls();
    const { api, session } = startApp(settings);
    await session.loginWithCredentials('ny@example.com', 'andet');
    assert.strictEqual(calls.password, 1);
    assert.deepStrictEqual(settings.get('account'), { email: 'ny@example.com', password: 'andet' });
    assert.strictEqual(settings.get('session').email, 'ny@example.com');
    assert.strictEqual(settings.get('session').token, api.token);
});

test('gemt session indeholder ikke adgangskoden', async () => {
    const settings = makeSettings();
    await startApp(settings).session.ensureSession(account);
    assert.ok(!settings._store.get('session').includes(account.password));
});

test('E3-session fra user/auth: fornyes ikke efter JWT-udløb, men bruges indtil LVI afviser den', async () => {
    const settings = makeSettings();
    userAuthGivesSession = true;
    try {
        await startApp(settings).session.ensureSession(account);
        const saved = settings.get('session');
        assert.ok(saved.token.startsWith('e3-session-'));
        resetCalls();
        now += 10 * MIN; // JWT'en (5 min) er udløbet, men tokenet er E3-sessionen
        const { api, session } = startApp(settings);
        await session.ensureSession();
        assert.strictEqual(calls.password + calls.refresh, 0);
        assert.strictEqual(api.token, saved.token);
    } finally {
        userAuthGivesSession = false;
    }
});

test('401 også efter fornyelse: gemt session kasseres, og næste forsøg logger helt ind', async () => {
    const settings = makeSettings();
    await startApp(settings).session.ensureSession(account);
    resetCalls();
    const { api } = startApp(settings);
    await assert.rejects(api.makeRequest('/smarthome/read/', {}), /logger ind forfra/);
    assert.strictEqual(calls.read, 2, 'første kald + ét forsøg efter refresh');
    assert.strictEqual(calls.refresh, 1);
    const saved = settings.get('session');
    assert.strictEqual(saved.token, null);
    assert.strictEqual(saved.refreshToken, null);

    // Også efter genstart: fuldt login, ikke den kasserede session
    resetCalls();
    await startApp(settings).session.ensureSession();
    assert.strictEqual(calls.password, 1);
    assert.strictEqual(calls.refresh, 0);
});

test('ingen konto og intet login på enheden: læsbar fejl uden netværkskald', async () => {
    const settings = makeSettings();
    resetCalls();
    await assert.rejects(startApp(settings).session.ensureSession({}), /Manglende loginoplysninger/);
    assert.strictEqual(calls.password + calls.refresh, 0);
});

// --- Kør ---------------------------------------------------------------------

(async () => {
    let failed = 0;
    for (const t of tests) {
        try {
            await t.fn();
            assert.deepStrictEqual(calls.other, [], 'uventede netværkskald');
            console.log(`✓ ${t.name}`);
        } catch (e) {
            failed++;
            console.log(`✗ ${t.name}\n    ${e.message}`);
        }
    }
    console.log(`\n${tests.length - failed}/${tests.length} bestået`);
    process.exit(failed ? 1 : 0);
})();
