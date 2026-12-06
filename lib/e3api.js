'use strict';

const fetch = require('node-fetch');
const crypto = require('crypto');

const { GV_BOOST, GV_COMFORT, GV_PROGRAM, SEMANTIC_TO_GV, isGvOff } = require('./modes');
const { PERIOD_TO_GV, PERIOD_TO_CONSIGNE } = require('./program');
const logSafe = require('./log-safe');

/** Maks. ventetid på login-/token-kald. Uden den kan et hængende Keycloak blokere i flere minutter. */
const AUTH_TIMEOUT_MS = 15000;

/** Korteste boost, CleverTouch-webappen tillader (config.timerMinDuration) */
const BOOST_MIN_SECONDS = 180;
/** Længste boost i CleverTouch: 43 dage, 23 timer, 59 minutter */
const BOOST_MAX_SECONDS = 43 * 86400 + 23 * 3600 + 59 * 60;

class E3Api {
    constructor(options) {
        this.homey = {
            log: options.log || console.log,
            error: options.error || console.error
        };
        this.baseUrl = 'https://e3.lvi.eu/api/v0.1/human';
        this.token = null;
        this.oauthAccessToken = null;
        /** JWT fra Keycloak med client_id app-front + klartekst-password — bruges som clevertouch til human/*-læsning */
        this.appFrontAccessToken = null;
        this.refreshToken = null;
        /** Samme Keycloak client_id som sidste password-grant (refresh_token virker kun med den) */
        this.oauthClientIdForRefresh = null;
        this.smarthomeId = null;
        this.email = options.email;
        this.password = options.password;
        this.deviceTokens = new Map();
        /** Udløbstidspunkter i ms (epoch). null = ukendt */
        this.accessTokenExpiresAt = null;
        this.refreshTokenExpiresAt = null;
        /** Kaldes, når tokens ændres, så app.js kan gemme sessionen (se lib/session-manager.js) */
        this.onSessionChanged = options.onSessionChanged || null;
        this._now = options.now || Date.now;

        // Log initialization
        this.homey.log('E3Api initialized with:', {
            hasEmail: !!this.email,
            baseUrl: this.baseUrl
        });
    }

    setDeviceToken(deviceId, token, smarthome_id) {
        // Log aldrig selve tokenet
        this.homey.log('Setting device token:', { deviceId, hasToken: !!token, hasSmarthomeId: !!smarthome_id });
        this.deviceTokens.set(deviceId, { token, smarthome_id });
    }

    setRefreshToken(refreshToken) {
        this.homey.log('Setting refresh token');
        this.refreshToken = refreshToken;
    }

    getDeviceToken(deviceId) {
        return this.deviceTokens.get(deviceId);
    }

    /**
     * Gemmer udløbstider fra et Keycloak-svar (expires_in / refresh_expires_in i sekunder).
     * Mangler expires_in, bruges JWT'ens exp. refresh_expires_in = 0 betyder offline-token uden udløb → null.
     */
    _noteTokenData(tokenData) {
        const now = this._now();
        if (tokenData.expires_in) {
            this.accessTokenExpiresAt = now + Number(tokenData.expires_in) * 1000;
        } else {
            this.accessTokenExpiresAt = this._jwtExpiresAt(tokenData.access_token);
        }
        if (tokenData.refresh_token) {
            this.refreshTokenExpiresAt = tokenData.refresh_expires_in
                ? now + Number(tokenData.refresh_expires_in) * 1000
                : this._jwtExpiresAt(tokenData.refresh_token);
        }
    }

    _jwtExpiresAt(jwt) {
        try {
            // base64url → base64 manuelt (ældre Node på Homey Pro 2019 kender ikke 'base64url')
            const part = String(jwt).split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
            const payload = JSON.parse(Buffer.from(part, 'base64').toString('utf8'));
            return payload.exp ? payload.exp * 1000 : null;
        } catch (e) {
            return null;
        }
    }

    _emitSessionChanged() {
        if (typeof this.onSessionChanged !== 'function') {
            return;
        }
        try {
            this.onSessionChanged();
        } catch (e) {
            this.homey.error('onSessionChanged fejlede:', e.message || e);
        }
    }

    /**
     * Udløbstiden gælder kun, når this.token er Keycloak-JWT'en. Er det en E3-session fra user/auth,
     * kendes udløbet ikke, og tokenet bruges, indtil LVI svarer 401 (som før A3).
     * Ukendt udløb tæller som gyldigt; så klarer 401-håndteringen i makeRequest det.
     */
    hasValidAccessToken(marginMs = 0) {
        if (!this.token) {
            return false;
        }
        if (this.token !== this.oauthAccessToken || this.accessTokenExpiresAt == null) {
            return true;
        }
        return this.accessTokenExpiresAt - marginMs > this._now();
    }

    hasValidRefreshToken(marginMs = 0) {
        if (!this.refreshToken) {
            return false;
        }
        return this.refreshTokenExpiresAt == null || this.refreshTokenExpiresAt - marginMs > this._now();
    }

    /** Session til lagring i app-indstillinger. Indeholder ikke adgangskoden. */
    getSessionSnapshot() {
        return {
            email: this.email || null,
            token: this.token,
            oauthAccessToken: this.oauthAccessToken,
            appFrontAccessToken: this.appFrontAccessToken,
            refreshToken: this.refreshToken,
            oauthClientIdForRefresh: this.oauthClientIdForRefresh,
            accessTokenExpiresAt: this.accessTokenExpiresAt,
            refreshTokenExpiresAt: this.refreshTokenExpiresAt,
            smarthomeId: this.smarthomeId,
        };
    }

    restoreSession(snapshot) {
        if (!snapshot) {
            return;
        }
        this.token = snapshot.token || null;
        this.oauthAccessToken = snapshot.oauthAccessToken || null;
        this.appFrontAccessToken = snapshot.appFrontAccessToken || null;
        this.refreshToken = snapshot.refreshToken || null;
        this.oauthClientIdForRefresh = snapshot.oauthClientIdForRefresh || null;
        this.accessTokenExpiresAt = snapshot.accessTokenExpiresAt ?? null;
        this.refreshTokenExpiresAt = snapshot.refreshTokenExpiresAt ?? null;
        this.smarthomeId = snapshot.smarthomeId ?? null;
    }

    clearSession() {
        this.restoreSession({});
        this.deviceTokens.clear();
    }

    /**
     * fetch med timeout til login-/token-kald (node-fetch v2 `timeout` dækker også svar-body).
     * Timeout giver en læsbar fejl i stedet for at hænge, når LVI's login-server er nede.
     */
    async _authFetch(url, options = {}) {
        try {
            return await fetch(url, { ...options, timeout: AUTH_TIMEOUT_MS });
        } catch (err) {
            if (err && err.type === 'request-timeout') {
                const host = new URL(url).host;
                throw new Error(`LVI login-server (${host}) svarede ikke inden for ${AUTH_TIMEOUT_MS / 1000} s – prøv igen senere`);
            }
            throw err;
        }
    }

    async get3PCookies() {
        try {
            // Step 1: Get initial 3p-cookies
            const step1Response = await this._authFetch('https://auth.e3.lvi.eu/realms/purmo/protocol/openid-connect/3p-cookies/step1.html', {
                method: 'GET',
                headers: {
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
                    'Accept-Language': 'da-DK,da;q=0.9,en-US;q=0.8,en;q=0.7',
                    'Connection': 'keep-alive',
                    'Host': 'auth.e3.lvi.eu',
                    'Referer': 'https://e3.lvi.eu/',
                    'Sec-Fetch-Dest': 'iframe',
                    'Sec-Fetch-Mode': 'navigate',
                    'Sec-Fetch-Site': 'same-site',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36'
                }
            });

            if (!step1Response.ok) {
                throw new Error(`Failed to get step1 3p-cookies: ${step1Response.status}`);
            }

            const step1Cookies = step1Response.headers.get('set-cookie');
            this.homey.log('Received step1 3p-cookies:', step1Cookies ? 'ja' : 'nej');

            // Step 2: Get final 3p-cookies
            const step2Response = await this._authFetch('https://auth.e3.lvi.eu/realms/purmo/protocol/openid-connect/3p-cookies/step2.html', {
                method: 'GET',
                headers: {
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
                    'Accept-Language': 'da-DK,da;q=0.9,en-US;q=0.8,en;q=0.7',
                    'Connection': 'keep-alive',
                    'Cookie': step1Cookies,
                    'Host': 'auth.e3.lvi.eu',
                    'Sec-Fetch-Dest': 'iframe',
                    'Sec-Fetch-Mode': 'navigate',
                    'Sec-Fetch-Site': 'same-origin',
                    'Upgrade-Insecure-Requests': '1',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36'
                }
            });

            if (!step2Response.ok) {
                throw new Error(`Failed to get step2 3p-cookies: ${step2Response.status}`);
            }

            const step2Cookies = step2Response.headers.get('set-cookie');
            this.homey.log('Received step2 3p-cookies:', step2Cookies ? 'ja' : 'nej');

            // Combine cookies from both steps
            const combinedCookies = [step1Cookies, step2Cookies].filter(Boolean).join('; ');

            return combinedCookies;
        } catch (error) {
            this.homey.error('Failed to get 3p-cookies:', error);
            throw error;
        }
    }

    /**
     * @returns {{ ok: boolean, status: number, tokenData: object }}
     */
    async _requestPasswordGrantToken(clientId, passwordValue, cookies) {
        const tokenUrl = 'https://auth.e3.lvi.eu/realms/purmo/protocol/openid-connect/token';
        const headers = {
            'Accept': 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
            'Origin': 'https://e3.lvi.eu',
            'Referer': 'https://e3.lvi.eu/',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
        };
        if (cookies) {
            headers['Cookie'] = cookies;
        }
        const tokenResponse = await this._authFetch(tokenUrl, {
            method: 'POST',
            headers,
            body: new URLSearchParams({
                grant_type: 'password',
                client_id: clientId,
                username: this.email,
                password: passwordValue,
            }).toString(),
        });
        const tokenText = await tokenResponse.text();
        let tokenData;
        try {
            tokenData = JSON.parse(tokenText);
        } catch (e) {
            return {
                ok: false,
                status: tokenResponse.status,
                tokenData: { error: 'parse_error', error_description: tokenText.slice(0, 200) },
            };
        }
        return { ok: tokenResponse.ok, status: tokenResponse.status, tokenData };
    }

    /**
     * Flere Keycloak-klienter: LVI kan afvise e3-web (invalid_client); clevertouch bruger app-front + klartekst.
     * 3p-cookies hentes kun ved fallback til e3-web/e3_mobile (hurtigere når app-front virker).
     */
    async _obtainOAuthTokenForLogin() {
        const hashedPassword = this._hashPassword(this.password);
        let cachedCookies = null;

        const attempts = [
            { label: 'app-front + klartekst', clientId: 'app-front', password: this.password, cookies: null },
            { label: 'e3-web + MD5', clientId: 'e3-web', password: hashedPassword, needsCookies: true },
            { label: 'e3_mobile + MD5', clientId: 'e3_mobile', password: hashedPassword, needsCookies: true },
        ];

        let lastErr = null;
        for (const a of attempts) {
            let cookieHeader = a.cookies;
            if (a.needsCookies) {
                if (cachedCookies === null) {
                    cachedCookies = await this.get3PCookies();
                }
                cookieHeader = cachedCookies;
            }
            const { ok, status, tokenData } = await this._requestPasswordGrantToken(a.clientId, a.password, cookieHeader);
            this.homey.log(`OAuth ${a.label}: HTTP ${status}`, tokenData.error || (tokenData.access_token ? 'access_token OK' : '?'));

            if (tokenData.access_token && ok) {
                return { tokenData, usedClientId: a.clientId };
            }

            if (tokenData.error === 'invalid_grant') {
                throw new Error('Ugyldige loginoplysninger - tjek venligst email og password');
            }

            lastErr = tokenData;
        }

        const msg = lastErr && (lastErr.error_description || lastErr.error)
            ? String(lastErr.error_description || lastErr.error)
            : 'Ukendt token-fejl';
        throw new Error(`Kunne ikke hente OAuth-token (prøvede app-front, e3-web, e3_mobile): ${msg}`);
    }

    /**
     * Kun til Homey pairing: Homey mobilapp timeouter "login"-handler efter ~3000 ms.
     * Ingen ERR_DB-gentagelser (5+10+20 s); ved user/auth-fejl bruges OAuth JWT som session (som clevertouch).
     */
    async loginPairingQuick() {
        if (!this.email || !this.password) {
            throw new Error('Email og password er påkrævet');
        }

        // Alle enheder deler samme E3Api-instans: genbrug et igangværende login for samme konto
        // i stedet for at starte ét pr. enhed (fx 5 samtidige logins ved app-start).
        if (this._loginInFlight && this._loginInFlight.email === this.email) {
            this.homey.log('loginPairingQuick: login er allerede i gang — venter på det');
            return this._loginInFlight.promise;
        }

        const promise = this._loginPairingQuick();
        const entry = { email: this.email, promise };
        this._loginInFlight = entry;
        try {
            return await promise;
        } finally {
            if (this._loginInFlight === entry) {
                this._loginInFlight = null;
            }
        }
    }

    async _loginPairingQuick() {
        this.homey.log('loginPairingQuick (hurtig til pairing, undgår Homey 3000ms-timeout)...');

        const { tokenData, usedClientId } = await this._obtainOAuthTokenForLogin();

        this.oauthAccessToken = tokenData.access_token;
        if (tokenData.refresh_token) {
            this.refreshToken = tokenData.refresh_token;
        }
        this.oauthClientIdForRefresh = usedClientId;
        this._noteTokenData(tokenData);

        if (usedClientId === 'app-front') {
            this.appFrontAccessToken = tokenData.access_token;
        } else {
            try {
                this.appFrontAccessToken = await this._fetchAppFrontToken();
            } catch (e) {
                this.homey.log('loginPairingQuick: app-front ekstra kald:', e.message || e);
                this.appFrontAccessToken = null;
            }
        }

        const cookies = await this.get3PCookies();
        const loginUrl = `${this.baseUrl}/user/auth`;
        const loginResponse = await this._authFetch(loginUrl, {
            method: 'POST',
            headers: {
                'Accept': 'application/json',
                'Authorization': `Bearer ${tokenData.access_token}`,
                'Content-Type': 'application/json',
                'Origin': 'https://e3.lvi.eu',
                'Referer': 'https://e3.lvi.eu/',
                'Cookie': cookies || '',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
            },
        });

        const loginText = await loginResponse.text();
        let loginData;
        try {
            loginData = JSON.parse(loginText);
        } catch (e) {
            this.homey.log('loginPairingQuick: user/auth ikke JSON — bruger OAuth JWT som session');
            this.token = tokenData.access_token;
            this.smarthomeId = null;
            this._emitSessionChanged();
            return { token: this.token, smarthomeId: this.smarthomeId };
        }

        if (String(loginData.code?.code) === '1' && loginData.data?.token) {
            this.token = loginData.data.token;
            this.smarthomeId = this._smarthomeIdFromLoginPayload(loginData);
            this.homey.log('loginPairingQuick: E3-session fra user/auth OK');
        } else {
            this.homey.log('loginPairingQuick: user/auth returnerede ikke session (fx ERR_DB) — bruger OAuth JWT', logSafe.summary(loginData));
            this.token = tokenData.access_token;
            this.smarthomeId = null;
        }

        try {
            await this.userRead();
        } catch (e) {
            this.homey.log('loginPairingQuick: userRead:', e.message || e);
        }

        await this.ensureSmarthomeId();
        this._emitSessionChanged();

        return {
            token: this.token,
            smarthomeId: this.smarthomeId,
        };
    }

    async login(retryCount = 0) {
        const MAX_RETRIES = 3;
        const RETRY_DELAY = 5000;

        if (!this.email || !this.password) {
            this.homey.error('Login fejlede: Manglende loginoplysninger', { email: !!this.email, password: !!this.password });
            throw new Error('Email og password er påkrævet');
        }

        try {
            this.homey.log('Starter login proces...');

            const { tokenData, usedClientId } = await this._obtainOAuthTokenForLogin();

            this.oauthAccessToken = tokenData.access_token;
            if (tokenData.refresh_token) {
                this.refreshToken = tokenData.refresh_token;
            }
            this.oauthClientIdForRefresh = usedClientId;

            const cookies = await this.get3PCookies();
            this.homey.log('Modtog 3p-cookies (til user/auth):', cookies ? 'ja' : '(ingen)');

            // Brug OAuth JWT til E3 session (/user/auth)
            const loginUrl = `${this.baseUrl}/user/auth`;
            this.homey.log('Laver login request til:', loginUrl, 'via OAuth-klient:', usedClientId);
            
            const loginResponse = await fetch(loginUrl, {
                method: 'POST',
                headers: {
                    'Accept': 'application/json',
                    'Authorization': `Bearer ${tokenData.access_token}`,
                    'Content-Type': 'application/json',
                    'Origin': 'https://e3.lvi.eu',
                    'Referer': 'https://e3.lvi.eu/',
                    'Cookie': cookies || '',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36'
                }
            });

            this.homey.log('Login response status:', loginResponse.status);
            this.homey.log('Login response headers:', JSON.stringify(logSafe.redact(loginResponse.headers.raw())));
            
            const loginText = await loginResponse.text();
            this.homey.log('Login response text:', loginText);
            
            let loginData;
            try {
                loginData = JSON.parse(loginText);
            } catch (error) {
                this.homey.error('Kunne ikke parse login response:', error);
                throw new Error('Ugyldig login response format');
            }
            
            this.homey.log('Login response data:', logSafe.summary(loginData));

            if (String(loginData.code?.code) === '7' && loginData.code?.key === 'ERR_DB') {
                if (retryCount < MAX_RETRIES) {
                    const delay = RETRY_DELAY * Math.pow(2, retryCount);
                    this.homey.error(`Database fejl (forsøg ${retryCount + 1}/${MAX_RETRIES}), prøver igen om ${delay/1000} sekunder...`);
                    await new Promise(resolve => setTimeout(resolve, delay));
                    return this.login(retryCount + 1);
                } else {
                    throw new Error('Maksimalt antal forsøg nået for database fejl');
                }
            }

            if (String(loginData.code?.code) !== '1' || !loginData.data?.token) {
                this.homey.error('Login fejlede med ugyldig response:', logSafe.summary(loginData));
                if (String(loginData.code?.code) === '6') {
                    throw new Error('Ugyldige loginoplysninger - tjek venligst email og password');
                }
                throw new Error('Login fejlede: ' + (loginData.data?.message || 'Ugyldigt response format'));
            }

            this.token = loginData.data.token;

            this.smarthomeId = this._smarthomeIdFromLoginPayload(loginData);

            this.homey.log('Login succesfuld', {
                token: this.token ? 'tilstede' : 'manglende',
                smarthomeId: this.smarthomeId
            });

            if (usedClientId === 'app-front') {
                this.appFrontAccessToken = tokenData.access_token;
                this.homey.log('app-front JWT genbruges til enhedsliste');
            } else {
                try {
                    this.appFrontAccessToken = await this._fetchAppFrontToken();
                    this.homey.log('app-front OAuth til enhedsliste: OK');
                } catch (e) {
                    this.homey.log('app-front OAuth (valgfrit):', e.message || e);
                    this.appFrontAccessToken = null;
                }
            }

            try {
                await this.userRead();
                this.homey.log('user/read efter login — smarthomeId:', this.smarthomeId ? 'fundet' : 'mangler');
            } catch (e) {
                this.homey.log('user/read efter login fejlede (fortsætter):', e.message || e);
            }

            await this.ensureSmarthomeId();

            return {
                token: this.token,
                smarthomeId: this.smarthomeId
            };

        } catch (error) {
            this.homey.error('Login fejl:', error);
            throw error;
        }
    }

    /**
     * smarthomes kommer ofte som { "0": { smarthome_id, ... } }. Object.values()[0] er ikke altid den primære bolig.
     */
    _smarthomeIdFromLoginPayload(loginData) {
        const ui = loginData?.data?.user_infos;
        const smarthomes = ui?.smarthomes;
        if (smarthomes && typeof smarthomes === 'object') {
            const z = smarthomes['0'] || smarthomes[0];
            if (z && z.smarthome_id) {
                return String(z.smarthome_id);
            }
            const vals = Object.values(smarthomes).filter(v => v && typeof v === 'object');
            if (vals.length && vals[0].smarthome_id) {
                return String(vals[0].smarthome_id);
            }
        }
        if (ui?.smarthome_id) {
            return String(ui.smarthome_id);
        }
        if (ui?.user_id) {
            this.homey.log('Bruger user_id som smarthome_id-fallback (kan give tom enhedsliste)');
            return String(ui.user_id);
        }
        return null;
    }

    _isE3ApiSuccess(data) {
        const c = data && data.code && data.code.code;
        // Læsning (user/smarthome read): clevertouch accepterer 1 og 8 som OK
        return c === 1 || c === '1' || c === 8 || c === '8';
    }

    /**
     * Enheder kan ligge i data.devices, data.smarthome.devices eller kun under zones[].devices.
     */
    _rawDevicesFromReadBody(data) {
        if (!this._isE3ApiSuccess(data) || !data.data) {
            return [];
        }
        const d = data.data;
        let raw = d.devices;
        if (raw === undefined && d.smarthome && d.smarthome.devices !== undefined) {
            raw = d.smarthome.devices;
        }
        if (raw === undefined || raw === null) {
            return [];
        }
        const list = Array.isArray(raw) ? raw : Object.values(raw);
        return list
            .filter(dev => dev && (dev.id_device || dev.id))
            .map(dev => ({
                ...dev,
                id_device: String(dev.id_device != null ? dev.id_device : dev.id),
            }));
    }

    _devicesFromZonesOnly(data) {
        if (!this._isE3ApiSuccess(data) || !data.data) {
            return [];
        }
        const zones = data.data.zones || [];
        const out = [];
        const seen = new Set();
        for (const z of zones) {
            for (const dev of z.devices || []) {
                const id = dev && (dev.id_device || dev.id);
                if (!id || seen.has(id)) {
                    continue;
                }
                seen.add(id);
                out.push({
                    ...dev,
                    id_device: String(dev.id_device != null ? dev.id_device : dev.id),
                    zone_label: dev.zone_label || z.zone_label
                });
            }
        }
        return out;
    }

    _mapDevicesWithZones(devices, data) {
        const zones = (data && data.data && data.data.zones) || [];
        return devices.map(device => {
            const zone = zones.find(z =>
                z.devices && z.devices.some(d => d && d.id_device === device.id_device)
            );
            this.homey.log('Device mapping:', {
                id: device.id_device,
                originalName: device.nom_appareil,
                zoneName: zone?.zone_label || device.zone_label || 'Unknown zone'
            });
            return {
                ...device,
                zone_label: device.zone_label || zone?.zone_label || device.nom_appareil
            };
        });
    }

    /**
     * Som clevertouch (https://github.com/hemphen/clevertouch): /user/read/ med { email } returnerer smarthomes[] med smarthome_id.
     */
    _mergeSmarthomeIdsFromUserPayload(data, intoSet) {
        if (!data || !data.data) {
            return;
        }
        const sh = data.data.smarthomes;
        if (!sh) {
            return;
        }
        if (Array.isArray(sh)) {
            sh.forEach(h => {
                if (h && h.smarthome_id) {
                    intoSet.add(String(h.smarthome_id));
                }
            });
        } else if (typeof sh === 'object') {
            Object.values(sh).forEach(h => {
                if (h && h.smarthome_id) {
                    intoSet.add(String(h.smarthome_id));
                }
            });
        }
    }

    async _discoverSmarthomeIds(bearerOverride) {
        const ids = new Set();
        if (this.smarthomeId !== undefined && this.smarthomeId !== null && String(this.smarthomeId) !== '') {
            ids.add(String(this.smarthomeId));
        }

        try {
            if (this.email) {
                try {
                    const ud = await this.makeRequest('/user/read/', { email: this.email }, 0, bearerOverride);
                    this.homey.log('user/read (kun email), success:', this._isE3ApiSuccess(ud));
                    this._mergeSmarthomeIdsFromUserPayload(ud, ids);
                } catch (e) {
                    this.homey.log('user/read med email fejlede:', e.message || e);
                }
            }

            try {
                const ud2 = await this.makeRequest('/user/read/', {
                    context: '1',
                    peremption: '15000',
                    lang: 'da_DA',
                    q: 'user',
                    func: 'read',
                    source: 'human',
                    api_version: 'v0.1',
                }, 0, bearerOverride);
                this.homey.log('user/read (fuld form), success:', this._isE3ApiSuccess(ud2));
                this._mergeSmarthomeIdsFromUserPayload(ud2, ids);
            } catch (e) {
                this.homey.log('user/read fuld form fejlede:', e.message || e);
            }
        } catch (e) {
            this.homey.log('_discoverSmarthomeIds:', e.message || e);
        }

        const list = [...ids];
        this.homey.log('Smarthome-ids til enhedsliste:', list.length);
        return list;
    }

    /**
     * Når user/auth ikke giver user_infos (JWT-only / ERR_DB), er this.smarthomeId tom — men user/read med JWT har stadig smarthomes.
     */
    async ensureSmarthomeId() {
        if (this.smarthomeId !== undefined && this.smarthomeId !== null && String(this.smarthomeId) !== '') {
            return this.smarthomeId;
        }
        const bearer = this.appFrontAccessToken || this.oauthAccessToken || this.token;
        if (!bearer || !this.email) {
            this.homey.log('ensureSmarthomeId: mangler bearer eller email');
            return null;
        }
        try {
            const ids = await this._discoverSmarthomeIds(bearer);
            if (ids.length > 0) {
                this.smarthomeId = ids[0];
                this.homey.log('ensureSmarthomeId sat fra API');
                return this.smarthomeId;
            }
        } catch (e) {
            this.homey.log('ensureSmarthomeId fejl:', e.message || e);
        }
        return null;
    }

    getSmarthomeIdForDevice(deviceId) {
        const da = deviceId != null ? this.getDeviceToken(deviceId) : null;
        if (da && da.smarthome_id !== undefined && da.smarthome_id !== null && String(da.smarthome_id) !== '') {
            return String(da.smarthome_id);
        }
        if (this.smarthomeId !== undefined && this.smarthomeId !== null && String(this.smarthomeId) !== '') {
            return String(this.smarthomeId);
        }
        return null;
    }

    /**
     * clevertouch kalder human/smarthome/read/ med KUN { smarthome_id } — ikke q/func/context.
     */
    async _getDevicesViaMinimalSmarthomeRead(bearerOverride) {
        const smarthomeIds = await this._discoverSmarthomeIds(bearerOverride);
        if (smarthomeIds.length === 0) {
            return { devices: null, lastData: null };
        }

        const merged = [];
        const seen = new Set();
        let lastData = null;

        for (const sid of smarthomeIds) {
            this.homey.log('Minimal smarthome/read');
            const data = await this.makeRequest('/smarthome/read/', { smarthome_id: sid }, 0, bearerOverride);
            lastData = data;

            if (data.code && String(data.code.code) === '6') {
                throw new Error('Authentication failed');
            }
            if (!this._isE3ApiSuccess(data)) {
                continue;
            }

            let rawList = this._rawDevicesFromReadBody(data);
            if (rawList.length === 0) {
                rawList = this._devicesFromZonesOnly(data);
            }
            const mapped = this._mapDevicesWithZones(rawList, data);
            for (const d of mapped) {
                if (d.id_device && !seen.has(d.id_device)) {
                    seen.add(d.id_device);
                    merged.push(d);
                }
            }
        }

        if (merged.length > 0) {
            return { devices: merged, lastData };
        }
        return { devices: null, lastData };
    }

    _getDevicesReadParamAttempts() {
        const baseParams = {
            context: '1',
            peremption: '15000',
            lang: 'da_DA',
            q: 'smarthome',
            func: 'read',
            source: 'human',
            api_version: 'v0.1',
        };
        const attempts = [
            { ...baseParams },
            { ...baseParams, gv_mode: 'read' },
        ];
        const sid = this.smarthomeId;
        if (sid !== undefined && sid !== null && String(sid) !== '') {
            const s = String(sid);
            attempts.push({ ...baseParams, smarthome_id: s });
            attempts.push({ ...baseParams, smarthome_id: s, gv_mode: 'read' });
        }
        return attempts;
    }

    async _runSmarthomeReadAttempts(paramAttempts, bearerOverride) {
        let lastData = null;

        for (const params of paramAttempts) {
            this.homey.log('Getting devices with params:', logSafe.redact(params));
            const data = await this.makeRequest('/smarthome/read/', params, 0, bearerOverride);
            lastData = data;
            this.homey.log('Get devices response:', logSafe.summary(data));

            if (data.code && String(data.code.code) === '6') {
                throw new Error('Authentication failed');
            }

            if (!this._isE3ApiSuccess(data)) {
                continue;
            }

            let rawList = this._rawDevicesFromReadBody(data);
            if (rawList.length === 0) {
                rawList = this._devicesFromZonesOnly(data);
            }
            if (rawList.length > 0) {
                return { devices: this._mapDevicesWithZones(rawList, data), lastData: data };
            }
        }

        return { devices: null, lastData };
    }

    async getDevices() {
        try {
            if (!this.token) {
                throw new Error('Not authenticated');
            }

            await this._ensureAppFrontToken();

            let devices = null;
            let lastData = null;

            if (this.appFrontAccessToken) {
                this.homey.log('getDevices: forsøg med app-front JWT først (reference: clevertouch / app-front)');
                const af = await this._getDevicesViaMinimalSmarthomeRead(this.appFrontAccessToken);
                devices = af.devices;
                lastData = af.lastData;
                if (!devices || devices.length === 0) {
                    const legacyAf = await this._runSmarthomeReadAttempts(this._getDevicesReadParamAttempts(), this.appFrontAccessToken);
                    devices = legacyAf.devices;
                    lastData = legacyAf.lastData;
                }
                if (devices && devices.length > 0) {
                    return devices;
                }
            }

            const minimal = await this._getDevicesViaMinimalSmarthomeRead();
            devices = minimal.devices;
            lastData = minimal.lastData;

            if (!devices || devices.length === 0) {
                const legacy = await this._runSmarthomeReadAttempts(this._getDevicesReadParamAttempts());
                devices = legacy.devices;
                lastData = legacy.lastData;
            }

            if ((!devices || devices.length === 0) && lastData && this._isE3ApiSuccess(lastData)) {
                try {
                    await this.userRead();
                    this.homey.log('getDevices: gentager efter userRead, smarthomeId:', this.smarthomeId ? 'fundet' : 'mangler');
                    const minimalAgain = await this._getDevicesViaMinimalSmarthomeRead();
                    if (minimalAgain.devices && minimalAgain.devices.length > 0) {
                        return minimalAgain.devices;
                    }
                    const second = await this._runSmarthomeReadAttempts(this._getDevicesReadParamAttempts());
                    devices = second.devices;
                    lastData = second.lastData;
                } catch (e) {
                    this.homey.log('getDevices: userRead retry fejlede:', e.message || e);
                }
            }

            if ((!devices || devices.length === 0) && this.oauthAccessToken) {
                this.homey.log('getDevices: prøver user/read + smarthome/read med OAuth JWT (clevertouch-stil)');
                try {
                    let oauthTry = await this._getDevicesViaMinimalSmarthomeRead(this.oauthAccessToken);
                    devices = oauthTry.devices;
                    lastData = oauthTry.lastData;
                    if (!devices || devices.length === 0) {
                        const legacyOauth = await this._runSmarthomeReadAttempts(this._getDevicesReadParamAttempts(), this.oauthAccessToken);
                        devices = legacyOauth.devices;
                        lastData = legacyOauth.lastData;
                    }
                } catch (e) {
                    this.homey.log('getDevices: OAuth fallback fejlede:', e.message || e);
                }
            }

            if (devices && devices.length > 0) {
                return devices;
            }

            if (lastData && this._isE3ApiSuccess(lastData)) {
                this.homey.log('getDevices: API OK men 0 enheder (data.data keys):', Object.keys(lastData.data || {}));
                return [];
            }

            if (lastData && String(lastData.code?.code) === '6') {
                throw new Error('Authentication failed');
            }

            throw new Error('Failed to get devices: ' + JSON.stringify(lastData));
        } catch (error) {
            this.homey.error('Error in getDevices:', error);
            throw error;
        }
    }

    async getDeviceStatus(deviceId) {
        try {
            let smarthome_id = this.getSmarthomeIdForDevice(deviceId);
            if (!smarthome_id) {
                await this.ensureSmarthomeId();
                smarthome_id = this.getSmarthomeIdForDevice(deviceId);
            }
            if (!smarthome_id) {
                throw new Error('smarthome_id mangler til status');
            }
            this.homey.log('Using device token for status request:', { deviceId });
            
            try {
                return await this.makeRequest(`/smarthome/read/`, {
                    'context': '1',
                    'smarthome_id': smarthome_id,
                    'id_device': deviceId,
                    'gv_mode': 'read',
                    'lang': 'da_DA',
                    'source': 'human',
                    'api_version': 'v0.1',
                    'peremption': '15000'
                });
            } catch (error) {
                if (error.message === 'Authentication failed') {
                    this.homey.log('Authentication failed, attempting to refresh token...');
                    
                    // In test environment, just throw the error
                    if (!this.homey.drivers) {
                        throw error;
                    }
                    
                    // Get stored credentials
                    const device = await this.homey.drivers.getDriver('yali-digital').getDevice({ id: deviceId });
                    const email = await device.getStoreValue('email');
                    const password = await device.getStoreValue('password');
                    
                    if (!email || !password) {
                        throw new Error('No stored credentials available for token refresh');
                    }
                    
                    // Perform new login
                    const authResult = await this.homey.app.login(email, password, deviceId);
                    
                    // Update device store with new token
                    await device.setStoreValue('token', authResult.token);
                    await device.setStoreValue('smarthome_id', authResult.smarthome_id);
                    
                    // Try request again with new token
                    return await this.makeRequest(`/smarthome/read/`, {
                        'context': '1',
                        'smarthome_id': this.getSmarthomeIdForDevice(deviceId),
                        'id_device': deviceId,
                        'gv_mode': 'read',
                        'lang': 'da_DA',
                        'source': 'human',
                        'api_version': 'v0.1',
                        'peremption': '15000'
                    });
                }
                throw error;
            }
        } catch (error) {
            this.homey.error('Failed to get device status:', error);
            throw error;
        }
    }

    _findDeviceInResponseData(data, deviceId) {
        const idStr = String(deviceId);
        if (!data) {
            return null;
        }
        if (data.devices) {
            if (Array.isArray(data.devices)) {
                const d = data.devices.find(x =>
                    String(x.id_device) === idStr || String(x.id) === idStr);
                if (d) {
                    return d;
                }
            } else {
                const d = data.devices[deviceId] || data.devices[idStr];
                if (d) {
                    return d;
                }
            }
        }
        const zones = data.zones || [];
        for (const z of zones) {
            for (const dev of z.devices || []) {
                if (String(dev.id_device) === idStr || String(dev.id) === idStr) {
                    return dev;
                }
            }
        }
        return null;
    }

    /**
     * Web/CleverTouch læser `general_mode` på smarthome-read. Log viser at query/push med id_device + query[general_mode]
     * giver OK_SET men read beholder general_mode=0 — prøv **kun** globalt felt (uden zone), før zone-sæt.
     */
    async _trySetGeneralModeOn(smarthome_id) {
        try {
            this.homey.log('trySetGeneralModeOn: query/push med kun query[general_mode]=1 (ingen id_device)');
            let r = await this.makeRequest('/query/push/', {
                smarthome_id: smarthome_id,
                context: '1',
                peremption: '15000',
                'query[general_mode]': '1',
            });
            this.homey.log('trySetGeneralModeOn query/push (global):', logSafe.summary(r));
            if (this._isE3ApiSuccess(r)) {
                await this._sleep(400);
                return;
            }
            this.homey.log('trySetGeneralModeOn: smarthome/set kun general_mode (ingen id_device)');
            r = await this.makeRequest('/smarthome/set/', {
                context: '1',
                smarthome_id: smarthome_id,
                lang: 'da_DA',
                source: 'human',
                api_version: 'v0.1',
                peremption: '15000',
                general_mode: '1',
            });
            this.homey.log('trySetGeneralModeOn smarthome/set (global):', logSafe.summary(r));
            await this._sleep(400);
        } catch (e) {
            this.homey.error('trySetGeneralModeOn fejlede — fortsætter med zone-setMode:', e && e.message);
        }
    }

    /** Pause mellem forsøg — egen metode, så offline-testen kan køre uden ventetid. */
    _sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    /**
     * Fælles skrivevej: human/smarthome/set/ og, hvis LVI svarer med en fejl (ofte ERR_DB), human/query/push/
     * (clevertouch-sporet) med ét genforsøg. Returnerer kun ved LVI-succes (code 1/8, fx OK_SET) — ellers kastes
     * en fejl, så Homey aldrig melder succes for en skrivning, LVI har afvist.
     *
     * @param {string} label - til log og fejltekst (fx 'setMode', 'setBoost')
     * @param {object} setBody - parametre til smarthome/set
     * @param {object} pushPayload - parametre til query/push (query[...]-felter)
     */
    async _writeWithPushFallback(label, setBody, pushPayload) {
        const setResponse = await this.makeRequest('/smarthome/set/', setBody);
        this.homey.log(`${label} smarthome/set response:`, logSafe.summary(setResponse));
        if (this._isE3ApiSuccess(setResponse)) {
            return setResponse;
        }

        const setCode = setResponse && setResponse.code;
        this.homey.log(
            `${label}: smarthome/set ikke OK (code=${setCode && setCode.code} key=${setCode && setCode.key}) — prøver query/push...`,
        );
        await this._sleep(1000);

        return await this._pushWithRetry(label, pushPayload, `smarthome/set: ${JSON.stringify(setCode)}, `);
    }

    /**
     * Kun human/query/push/ med ét genforsøg — sådan skriver CleverTouch-webappen altid.
     * Returnerer kun ved LVI-succes; ellers kastes en fejl.
     */
    async _pushWithRetry(label, pushPayload, errorPrefix = '') {
        let pushResponse = await this.makeRequest('/query/push/', pushPayload);
        this.homey.log(`${label} query/push response:`, logSafe.summary(pushResponse));
        if (!this._isE3ApiSuccess(pushResponse)) {
            await this._sleep(1500);
            pushResponse = await this.makeRequest('/query/push/', pushPayload);
            this.homey.log(`${label} query/push retry:`, logSafe.summary(pushResponse));
        }
        if (this._isE3ApiSuccess(pushResponse)) {
            return pushResponse;
        }

        throw new Error(
            `LVI afviste ${label} (${errorPrefix}query/push: ${JSON.stringify(pushResponse && pushResponse.code)})`,
        );
    }

    /** Fælles felter til smarthome/set for én enhed */
    _setBodyForDevice(smarthome_id, deviceId) {
        return {
            context: '1',
            smarthome_id: smarthome_id,
            id_device: deviceId,
            lang: 'da_DA',
            source: 'human',
            api_version: 'v0.1',
            peremption: '15000',
        };
    }

    /** Fælles felter til query/push for én enhed; `fields` får query[...]-navne */
    _pushPayloadForDevice(smarthome_id, deviceId, fields) {
        const payload = {
            smarthome_id: smarthome_id,
            context: '1',
            peremption: '15000',
            'query[id_device]': String(deviceId),
        };
        for (const [key, value] of Object.entries(fields)) {
            payload[`query[${key}]`] = String(value);
        }
        return payload;
    }

    _requireSmarthomeId(deviceId) {
        if (!this.token) {
            throw new Error('Not authenticated');
        }
        const smarthome_id = this.getSmarthomeIdForDevice(deviceId);
        if (!smarthome_id) {
            throw new Error('Not logged in (mangler smarthome_id)');
        }
        return smarthome_id;
    }

    /**
     * Sæt tilstand for én enhed. `mode` er LVI gv_mode som i lib/modes.js:
     * 0 komfort, 1 slukket, 2 frost, 3 eco. Boost går via setBoost, program via setProgram.
     *
     * Svaret bekræfter kun, at LVI har modtaget kommandoen. smarthome/read kan vise den gamle tilstand i op til
     * ca. 1 min — det håndterer enheden (pending-tilstand i device.js), ikke denne metode.
     */
    async setMode(deviceId, mode) {
        if (mode === GV_PROGRAM || mode === GV_BOOST) {
            throw new Error(`setMode(${mode}): brug ${mode === GV_PROGRAM ? 'setProgram' : 'setBoost'}`);
        }
        const validModes = Object.values(SEMANTIC_TO_GV);
        if (!validModes.includes(mode)) {
            throw new Error(`Invalid mode: ${mode}. Valid modes are: ${validModes.join(', ')}`);
        }
        const smarthome_id = this._requireSmarthomeId(deviceId);

        this.homey.log(`Setting mode to ${mode} for device ${deviceId}`);

        try {
            /**
             * Når hele boligen er globalt slukket (general_mode=0 i read), ignorerer skyen ofte rene gv_mode-skift
             * — web/CleverTouch opdateres ikke. Bed derfor altid LVI om at tænde globalt (general_mode=1), også ved sluk:
             * det er den vej, sluk blev bekræftet i CleverTouch 2026-10-26. general_mode=0 sendes aldrig (ville slukke hele hjemmet).
             */
            await this._trySetGeneralModeOn(smarthome_id);

            const fields = { gv_mode: mode, nv_mode: mode, general_mode: '1' };

            return await this._writeWithPushFallback(
                'setMode',
                { ...this._setBodyForDevice(smarthome_id, deviceId), ...fields },
                this._pushPayloadForDevice(smarthome_id, deviceId, fields),
            );
        } catch (error) {
            this.homey.error('Failed to set mode:', error);
            throw error;
        }
    }

    /**
     * Skift til program som CleverTouch-webappen (saveChoice): gv_mode = nv_mode = periodens tal
     * (8 komfort, 11 eco, 16 booster) og consigne_manuel = periodens temperatur. Perioden findes med
     * lib/program.js ud fra skemaet; `device` er enhedens række fra smarthome/read.
     */
    async setProgram(deviceId, period, device) {
        const gv = PERIOD_TO_GV[period];
        if (!gv) {
            throw new Error(`Ukendt program-periode: ${period}`);
        }
        const consigne = device && device[PERIOD_TO_CONSIGNE[period]];
        if (consigne == null || consigne === '') {
            throw new Error(`setProgram: ${PERIOD_TO_CONSIGNE[period]} mangler i enhedens data`);
        }
        const smarthome_id = this._requireSmarthomeId(deviceId);
        this.homey.log(`Setting program (${period} → gv_mode ${gv}) for device ${deviceId}`);

        try {
            await this._trySetGeneralModeOn(smarthome_id);
            const fields = { gv_mode: gv, nv_mode: gv, consigne_manuel: String(consigne), general_mode: '1' };
            return await this._writeWithPushFallback(
                'setProgram',
                { ...this._setBodyForDevice(smarthome_id, deviceId), ...fields },
                this._pushPayloadForDevice(smarthome_id, deviceId, fields),
            );
        } catch (error) {
            this.homey.error('Failed to set program:', error);
            throw error;
        }
    }

    /**
     * Opdater én consigne (måltemperatur) for den tilstand, enheden står i (gvMode/nvMode sendes med uændret).
     * `extraFields` sendes med (fx consigne_manuel i program).
     */
    async setSmarthomeConsigne(deviceId, consigneField, deviceTempInt, gvMode, nvMode, extraFields = {}) {
        const allowed = new Set([
            'consigne_confort', 'consigne_eco', 'consigne_hg', 'consigne_boost', 'consigne_manuel',
        ]);
        if (!allowed.has(consigneField)) {
            throw new Error(`Ugyldigt consigne-felt: ${consigneField}`);
        }
        const smarthome_id = this._requireSmarthomeId(deviceId);
        const gv = gvMode != null ? String(gvMode) : GV_COMFORT;
        const nv = nvMode != null ? String(nvMode) : gv;
        const fields = {
            gv_mode: gv,
            nv_mode: nv,
            [consigneField]: String(deviceTempInt),
        };
        for (const [key, value] of Object.entries(extraFields)) {
            fields[key] = String(value);
        }
        if (!isGvOff(gv)) {
            fields.general_mode = '1';
        }
        this.homey.log('setSmarthomeConsigne:', { deviceId, ...fields });
        return await this._writeWithPushFallback(
            'setSmarthomeConsigne',
            { ...this._setBodyForDevice(smarthome_id, deviceId), ...fields },
            this._pushPayloadForDevice(smarthome_id, deviceId, fields),
        );
    }

    /**
     * Start boost med varighed i sekunder — præcis som CleverTouch-webappens "Start boost mode" (goBoostTimer):
     * kun query/push med time_boost, nv_mode=4, gv_mode=4, consigne_boost og consigne_manuel (= boost-temperaturen,
     * LVI-heltal). Ingen general_mode. 180 s til 43 d 23 t 59 min.
     */
    async setBoost(deviceId, duration, consigneBoost) {
        const seconds = Math.round(Number(duration));
        if (!Number.isFinite(seconds) || seconds < BOOST_MIN_SECONDS || seconds > BOOST_MAX_SECONDS) {
            throw new Error(`Ugyldig boost-varighed: ${duration} (skal være ${BOOST_MIN_SECONDS}–${BOOST_MAX_SECONDS} s)`);
        }
        const temp = consigneBoost != null ? String(consigneBoost).trim() : '';
        if (!/^\d+$/.test(temp)) {
            throw new Error(`setBoost: boost-temperatur mangler (consigne_boost=${consigneBoost})`);
        }
        const smarthome_id = this._requireSmarthomeId(deviceId);

        this.homey.log(`Setting boost duration to ${seconds} seconds for device ${deviceId}`);

        try {
            return await this._pushWithRetry('setBoost', this._pushPayloadForDevice(smarthome_id, deviceId, {
                time_boost: String(seconds),
                nv_mode: GV_BOOST,
                gv_mode: GV_BOOST,
                consigne_boost: temp,
                consigne_manuel: temp,
            }));
        } catch (error) {
            this.homey.error('Failed to set boost:', error);
            throw error;
        }
    }

    /** Stop boost-timeren som webappen (killBoostTimer): kun query/push med time_boost=0. */
    async stopBoost(deviceId) {
        const smarthome_id = this._requireSmarthomeId(deviceId);
        this.homey.log(`Stopping boost for device ${deviceId}`);
        try {
            return await this._pushWithRetry('stopBoost', this._pushPayloadForDevice(smarthome_id, deviceId, {
                time_boost: '0',
            }));
        } catch (error) {
            this.homey.error('Failed to stop boost:', error);
            throw error;
        }
    }

    /**
     * Ugeskemaet for én enhed som CleverTouch-webappen: human/sandbox/convert_program/ med enhedens `id` fra read
     * (fx '<base64>#C001-000', ikke id_device). Returnerer data.program (dag 0 = søndag); se lib/program.js.
     */
    async getProgram(deviceUid) {
        if (!deviceUid) {
            throw new Error('getProgram: enhedens id mangler');
        }
        const response = await this.makeRequest('/sandbox/convert_program/', {
            device_id: String(deviceUid),
            width: '278',
            now: String(Math.floor(Date.now() / 1000)),
        });
        const program = response && response.data && response.data.program;
        if (!this._isE3ApiSuccess(response) || !program) {
            throw new Error(`convert_program fejlede: ${JSON.stringify(response && response.code)}`);
        }
        return program;
    }

    async makeRequest(endpoint, params = {}, retryCount = 0, bearerOverride) {
        const MAX_RETRIES = 3;
        const TIMEOUT = 10000; // Øget til 10 sekunder
        const BASE_DELAY = 1000;

        const bearer = bearerOverride !== undefined ? bearerOverride : this.token;
        if (!bearer) {
            throw new Error('Not authenticated');
        }

        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), TIMEOUT);

            this.homey.log(`Making request to ${endpoint} with params:`, logSafe.redact(params));

                const response = await fetch(`${this.baseUrl}${endpoint}`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/x-www-form-urlencoded',
                        'Accept': 'application/json, text/plain, */*',
                        'Accept-Language': 'da-DK,da;q=0.9,en-US;q=0.8,en;q=0.7',
                        'Connection': 'keep-alive',
                        'Origin': 'https://e3.lvi.eu',
                    'Referer': 'https://e3.lvi.eu/mobile/dist/',
                        'Authorization': `Bearer ${bearer}`,
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36'
                },
                body: new URLSearchParams(params).toString(),
                signal: controller.signal
            });

            clearTimeout(timeoutId);

            if (response.status === 401) {
                if (bearerOverride === undefined && retryCount > 0) {
                    // Også det fornyede token afvises: kassér sessionen, så næste forsøg logger helt ind
                    // (ellers ville en gemt, ubrugelig session overleve genstart)
                    this.homey.log('401 også efter fornyelse — kasserer sessionen');
                    this.clearSession();
                    this._emitSessionChanged();
                    const err = new Error('LVI afviste login-token – logger ind forfra ved næste forsøg');
                    err.noRetry = true;
                    throw err;
                }
                if (bearerOverride === undefined) {
                    this.homey.log('Token expired, attempting to refresh...');
                    await this.refreshAccessToken();
                    if (retryCount < MAX_RETRIES) {
                        return this.makeRequest(endpoint, params, retryCount + 1, bearerOverride);
                    }
                } else {
                    this.homey.log('401 med OAuth-bearer — ingen session-refresh');
                }
            }

                if (!response.ok) {
                    const errorText = await response.text();
                this.homey.error(`Request failed (attempt ${retryCount + 1}/${MAX_RETRIES}):`, {
                        endpoint,
                        status: response.status,
                        error: errorText
                    });

                if (retryCount < MAX_RETRIES) {
                    const delay = BASE_DELAY * Math.pow(2, retryCount);
                    this.homey.log(`Retrying in ${delay}ms...`);
                    await new Promise(resolve => setTimeout(resolve, delay));
                    return this.makeRequest(endpoint, params, retryCount + 1, bearerOverride);
                    }

                    throw new Error(`HTTP error! status: ${response.status}, error: ${errorText}`);
                }

                const data = await response.json();
            this.homey.log(`API Response ${endpoint}:`, logSafe.summary(data));
            
            return data;
        } catch (error) {
            if (error.noRetry) {
                throw error;
            }
            if (error.name === 'AbortError') {
                this.homey.error('Request timeout');
                if (retryCount < MAX_RETRIES) {
                    const delay = BASE_DELAY * Math.pow(2, retryCount);
                    this.homey.log(`Retrying after timeout in ${delay}ms...`);
                            await new Promise(resolve => setTimeout(resolve, delay));
                    return this.makeRequest(endpoint, params, retryCount + 1, bearerOverride);
                }
            }

            if (retryCount < MAX_RETRIES) {
                const delay = BASE_DELAY * Math.pow(2, retryCount);
                this.homey.log(`Retrying after error in ${delay}ms...`);
                    await new Promise(resolve => setTimeout(resolve, delay));
                return this.makeRequest(endpoint, params, retryCount + 1, bearerOverride);
                }

                throw error;
        }
    }

    /**
     * Nyt OAuth access_token når refresh fejler eller mangler (samme som loginPairingQuick grant).
     */
    async _obtainNewOAuthViaPasswordGrant() {
        if (!this.email || !this.password) {
            throw new Error('Kan ikke forny token — mangler email/password på API-instansen');
        }
        this.homey.log('Henter nyt OAuth-token via password-grant (app-front / e3-web / e3_mobile)...');
        const { tokenData, usedClientId } = await this._obtainOAuthTokenForLogin();
        this.oauthClientIdForRefresh = usedClientId;
        this.oauthAccessToken = tokenData.access_token;
        this.appFrontAccessToken = usedClientId === 'app-front' ? tokenData.access_token : this.appFrontAccessToken;
        if (tokenData.refresh_token) {
            this.refreshToken = tokenData.refresh_token;
        }
        this.token = tokenData.access_token;
        this._noteTokenData(tokenData);
        this.homey.log('Nyt bearer-token sat (password-grant, klient:', usedClientId + ')');
        this._emitSessionChanged();
        return tokenData;
    }

    async refreshAccessToken() {
        try {
            if (!this.refreshToken) {
                await this._obtainNewOAuthViaPasswordGrant();
                return { access_token: this.token };
            }

            const clientId = this.oauthClientIdForRefresh || 'app-front';
            const params = new URLSearchParams();
            params.append('grant_type', 'refresh_token');
            params.append('refresh_token', this.refreshToken);
            params.append('client_id', clientId);

            const response = await this._authFetch('https://auth.e3.lvi.eu/realms/purmo/protocol/openid-connect/token', {
                method: 'POST',
                headers: {
                    'Accept': '*/*',
                    'Accept-Language': 'da-DK,da;q=0.9,en-US;q=0.8,en;q=0.7',
                    'Connection': 'keep-alive',
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'Host': 'auth.e3.lvi.eu',
                    'Origin': 'https://e3.lvi.eu',
                    'Referer': 'https://e3.lvi.eu/',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
                },
                body: params.toString(),
            });

            if (!response.ok) {
                const errorText = await response.text();
                this.homey.error('OAuth refresh fejlede:', { clientId, status: response.status, error: errorText });
                await this._obtainNewOAuthViaPasswordGrant();
                return { access_token: this.token };
            }

            const data = await response.json();
            this.homey.log('Token refresh OK (client:', clientId + ')');

            if (!data.access_token) {
                await this._obtainNewOAuthViaPasswordGrant();
                return { access_token: this.token };
            }

            this.token = data.access_token;
            if (data.refresh_token) {
                this.refreshToken = data.refresh_token;
            }
            this.oauthAccessToken = data.access_token;
            if (clientId === 'app-front') {
                this.appFrontAccessToken = data.access_token;
            }
            this._noteTokenData(data);

            this.homey.log('Successfully refreshed access token');
            this._emitSessionChanged();
            return data;
        } catch (error) {
            this.homey.error('Failed to refresh token:', error);
            throw error;
        }
    }

    /**
     * LVI E3 human API temperaturfelter (consigne_*, temperature_air): heltal T hvor °C = (T - 320) / 18
     * (samme som clevertouch Temperature-klassen — ikke "deciCelsius" / 10).
     */
    deciCelsiusToCelsius(value) {
        if (value === undefined || value === null || value === '') {
            return null;
        }
        const parsed = parseFloat(value);
        if (isNaN(parsed)) {
            return null;
        }
        return (parsed - 320) / 18;
    }

    /** °C → LVI device-heltal til smarthome/set */
    celsiusToLviDeviceTemperature(celsius) {
        if (celsius === undefined || celsius === null || celsius === '') {
            return null;
        }
        const parsed = parseFloat(celsius);
        if (isNaN(parsed)) {
            return null;
        }
        return Math.round(18 * parsed + 320);
    }

    async userRead(useToken = null) {
        try {
            const params = new URLSearchParams();
            params.append('context', '1');
            params.append('peremption', '15000');
            params.append('lang', 'da_DA');
            params.append('q', 'user');
            params.append('func', 'read');
            params.append('source', 'human');
            params.append('api_version', 'v0.1');

            const response = await fetch(`${this.baseUrl}/user/read/`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'Accept': 'application/json, text/plain, */*',
                    'Accept-Language': 'en-US,en;q=0.9',
                    'Origin': 'https://e3.lvi.eu',
                    'Referer': 'https://e3.lvi.eu/mobile/dist/',
                    'Authorization': `Bearer ${useToken || this.token}`,
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36'
                },
                body: params.toString()
            });

            if (!response.ok) {
                throw new Error(`HTTP error! status: ${response.status}`);
            }

            const responseData = await response.json();
            this.homey.log('User read response:', logSafe.summary(responseData));

            if (responseData.code?.key === 'ERR_AUTH') {
                throw new Error('Authentication failed');
            }

            // Store important user information
            if (responseData.data) {
                this.user_id = responseData.data.user_id;
                if (responseData.data.email) {
                    this.email = responseData.data.email;
                }
                if (responseData.data.token) {
                    this.token = responseData.data.token;
                }
                this.token_expire = responseData.data.token_expire;
                this.lang_code = responseData.data.lang_code;

                const sh = responseData.data.smarthomes;
                let smarthome = null;
                if (sh && typeof sh === 'object') {
                    smarthome = sh['0'] || sh[0] || Object.values(sh).find(v => v && v.smarthome_id);
                }
                if (smarthome && smarthome.smarthome_id) {
                    this.smarthomeId = smarthome.smarthome_id;
                    this.mac_address = smarthome.mac_address;
                    this.latitude = smarthome.latitude;
                    this.longitude = smarthome.longitude;
                    this.param_c_f = smarthome.param_c_f;
                    this.address_position = smarthome.address_position;
                    this.general_mode = smarthome.general_mode;
                    this.holiday_mode = smarthome.holiday_mode;
                }
            }

            return responseData;
        } catch (error) {
            this.homey.error('User read error:', error);
            throw error;
        }
    }

    async getLastCGU() {
        try {
            const params = new URLSearchParams();
            params.append('q', 'sandbox');
            params.append('func', 'get_last_cgu');
            params.append('source', 'human');
            params.append('api_version', 'v0.1');
            
            const response = await fetch(`${this.baseUrl}/sandbox/get_last_cgu/`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'Accept': 'application/json, text/plain, */*',
                    'Accept-Language': 'da-DK,da;q=0.9,en-US;q=0.8,en;q=0.7',
                    'Accept-Encoding': 'gzip, deflate, br, zstd',
                    'Connection': 'keep-alive',
                    'Host': 'e3.lvi.eu',
                    'Origin': 'https://e3.lvi.eu',
                    'Referer': 'https://e3.lvi.eu/mobile/dist/',
                    'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
                    'sec-ch-ua-mobile': '?0',
                    'sec-ch-ua-platform': '"Windows"',
                    'sec-fetch-dest': 'empty',
                    'sec-fetch-mode': 'cors',
                    'sec-fetch-site': 'same-origin',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
                },
                body: params.toString()
            });

            if (!response.ok) {
                throw new Error(`HTTP error! status: ${response.status}`);
            }

            const responseData = await response.json();
            this.homey.log('Get last CGU response:', logSafe.summary(responseData));
            return responseData;
        } catch (error) {
            this.homey.error('Get last CGU error:', error);
            throw error;
        }
    }

    async getDbVersion() {
        try {
            const params = new URLSearchParams();
            params.append('q', 'sandbox');
            params.append('func', 'get_db_version');
            params.append('source', 'human');
            params.append('api_version', 'v0.1');
            
            const response = await fetch(`${this.baseUrl}/sandbox/get_db_version/`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'Accept': 'application/json, text/plain, */*',
                    'Accept-Language': 'da-DK,da;q=0.9,en-US;q=0.8,en;q=0.7',
                    'Accept-Encoding': 'gzip, deflate, br, zstd',
                    'Connection': 'keep-alive',
                    'Host': 'e3.lvi.eu',
                    'Origin': 'https://e3.lvi.eu',
                    'Referer': 'https://e3.lvi.eu/mobile/dist/',
                    'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
                    'sec-ch-ua-mobile': '?0',
                    'sec-ch-ua-platform': '"Windows"',
                    'sec-fetch-dest': 'empty',
                    'sec-fetch-mode': 'cors',
                    'sec-fetch-site': 'same-origin',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
                },
                body: params.toString()
            });

            if (!response.ok) {
                throw new Error(`HTTP error! status: ${response.status}`);
            }

            const responseData = await response.json();
            this.homey.log('Get DB version response:', logSafe.summary(responseData));
            return responseData;
        } catch (error) {
            this.homey.error('Get DB version error:', error);
            throw error;
        }
    }

    async getLang() {
        try {
            const params = new URLSearchParams();
            params.append('q', 'user');
            params.append('func', 'get_lang');
            params.append('source', 'human');
            params.append('api_version', 'v0.1');
            params.append('lang', 'da_DA');
            
            const response = await fetch(`${this.baseUrl}/user/get_lang/`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'Accept': 'application/json, text/plain, */*',
                    'Accept-Language': 'da-DK,da;q=0.9,en-US;q=0.8,en;q=0.7',
                    'Accept-Encoding': 'gzip, deflate, br, zstd',
                    'Connection': 'keep-alive',
                    'Host': 'e3.lvi.eu',
                    'Origin': 'https://e3.lvi.eu',
                    'Referer': 'https://e3.lvi.eu/mobile/dist/',
                    'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
                    'sec-ch-ua-mobile': '?0',
                    'sec-ch-ua-platform': '"Windows"',
                    'sec-fetch-dest': 'empty',
                    'sec-fetch-mode': 'cors',
                    'sec-fetch-site': 'same-origin',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
                },
                body: params.toString()
            });

            if (!response.ok) {
                throw new Error(`HTTP error! status: ${response.status}`);
            }

            const responseData = await response.json();
            this.homey.log('Get lang response:', logSafe.summary(responseData));
            return responseData;
        } catch (error) {
            this.homey.error('Get lang error:', error);
            throw error;
        }
    }

    async getCurrentTimestamp() {
        try {
            const params = new URLSearchParams();
            params.append('source', 'human');
            params.append('api_version', 'v0.1');
            params.append('context', '1');
            params.append('peremption', '15000');
            
            const response = await fetch(`${this.baseUrl}/api/v0.1/human/sandbox/get_current_timestamp/`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'Accept': 'application/json, text/plain, */*',
                    'Accept-Language': 'da-DK,da;q=0.9,en-US;q=0.8,en;q=0.7',
                    'Connection': 'keep-alive',
                    'Origin': 'https://e3.lvi.eu',
                    'Referer': 'https://e3.lvi.eu/mobile/dist/views/smarthome/list.html',
                    'Cookie': 'offline_mode=false; remember_me=true'
                },
                body: params.toString()
            });

            if (!response.ok) {
                throw new Error(`HTTP error! status: ${response.status}`);
            }

            const data = await response.json();
            
            if (data.code && data.code.code !== '1') {
                throw new Error(`API error: ${data.code.value}`);
            }

            return data.data;
        } catch (error) {
            this.homey.error('Failed to get current timestamp:', error);
            throw error;
        }
    }

    async getErrors() {
        try {
            const params = new URLSearchParams();
            params.append('q', 'smarthome');
            params.append('func', 'get_errors');
            params.append('source', 'human');
            params.append('api_version', 'v0.1');
            params.append('lang', 'da_DA');
            
            const response = await fetch(`${this.baseUrl}/smarthome/get_errors/`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'Accept': 'application/json, text/plain, */*',
                    'Accept-Language': 'da-DK,da;q=0.9,en-US;q=0.8,en;q=0.7',
                    'Accept-Encoding': 'gzip, deflate, br, zstd',
                    'Connection': 'keep-alive',
                    'Host': 'e3.lvi.eu',
                    'Origin': 'https://e3.lvi.eu',
                    'Referer': 'https://e3.lvi.eu/mobile/dist/',
                    'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
                    'sec-ch-ua-mobile': '?0',
                    'sec-ch-ua-platform': '"Windows"',
                    'sec-fetch-dest': 'empty',
                    'sec-fetch-mode': 'cors',
                    'sec-fetch-site': 'same-origin',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
                },
                body: params.toString()
            });

            if (!response.ok) {
                throw new Error(`HTTP error! status: ${response.status}`);
            }

            const responseData = await response.json();
            this.homey.log('Get errors response:', logSafe.summary(responseData));
            return responseData;
        } catch (error) {
            this.homey.error('Get errors error:', error);
            throw error;
        }
    }

    async readDemo() {
        try {
            const params = new URLSearchParams();
            params.append('q', 'mobile');
            params.append('func', 'read_demo');
            params.append('source', 'human');
            params.append('api_version', 'v0.1');
            
            const response = await fetch(`${this.baseUrl}/mobile/read_demo/`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'Accept': 'application/json, text/plain, */*',
                    'Accept-Language': 'da-DK,da;q=0.9,en-US;q=0.8,en;q=0.7',
                    'Accept-Encoding': 'gzip, deflate, br, zstd',
                    'Connection': 'keep-alive',
                    'Host': 'e3.lvi.eu',
                    'Origin': 'https://e3.lvi.eu',
                    'Referer': 'https://e3.lvi.eu/mobile/dist/',
                    'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
                    'sec-ch-ua-mobile': '?0',
                    'sec-ch-ua-platform': '"Windows"',
                    'sec-fetch-dest': 'empty',
                    'sec-fetch-mode': 'cors',
                    'sec-fetch-site': 'same-origin',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
                },
                body: params.toString()
            });

            if (!response.ok) {
                throw new Error(`HTTP error! status: ${response.status}`);
            }

            const responseData = await response.json();
            this.homey.log('Read demo response:', logSafe.summary(responseData));
            return responseData;
        } catch (error) {
            this.homey.error('Read demo error:', error);
            throw error;
        }
    }

    async getAccountInfo() {
        if (!this.token) {
            throw new Error('Not authenticated');
        }

        try {
            const response = await fetch('https://auth.e3.lvi.eu/realms/purmo/account', {
                method: 'GET',
                headers: {
                    'Accept': 'application/json',
                    'Accept-Language': 'da-DK,da;q=0.9,en-US;q=0.8,en;q=0.7',
                    'Authorization': `bearer ${this.token}`,
                    'Cache-Control': 'no-cache',
                    'Connection': 'keep-alive',
                    'Origin': 'https://e3.lvi.eu',
                    'Pragma': 'no-cache',
                    'Referer': 'https://e3.lvi.eu/',
                    'Sec-Fetch-Dest': 'empty',
                    'Sec-Fetch-Mode': 'cors',
                    'Sec-Fetch-Site': 'same-site'
                }
            });

            if (!response.ok) {
                const errorText = await response.text();
                this.homey.error('Account info request failed:', {
                    status: response.status,
                    statusText: response.statusText,
                    error: errorText
                });
                throw new Error(`Failed to get account info: ${response.status}`);
            }

            const accountInfo = await response.json();
            this.homey.log('Account info response:', logSafe.summary(accountInfo));

            // Store relevant account information
            if (accountInfo.attributes) {
                this.user_id = accountInfo.attributes.user_id?.[0];
                this.lang_code = accountInfo.attributes.lang_code?.[0];
                this.optin_stats = accountInfo.attributes.optin_stats?.[0];
                this.cgu_id = accountInfo.attributes.cgu_id?.[0];
                this.state = accountInfo.attributes.state?.[0];
                this.date_creation = accountInfo.attributes.date_creation?.[0];
            }

            return accountInfo;
        } catch (error) {
            this.homey.error('Get account info error:', error);
            throw error;
        }
    }

    async initialize() {
        try {
            // Only call endpoints that don't require authentication first
            await this.getDbVersion();
            await this.readDemo();
            await this.getLastCGU();
            await this.getCurrentTimestamp();

            // Then perform login
            const loginResult = await this.login();
            this.token = loginResult.token;
            this.smarthomeId = loginResult.smarthomeId;

            // Get account information
            await this.getAccountInfo();

            // Now that we have a token, call endpoints that require authentication
            await this.getLang();
            await this.getErrors();

            // After successful login, get devices
            return await this.getDevices();
        } catch (error) {
            this.homey.error('Initialization error:', error);
            throw error;
        }
    }

    _hashPassword(password) {
        // Single MD5 hash
        return crypto.createHash('md5').update(password).digest('hex').toLowerCase();
    }

    /**
     * Samme som hemphen/clevertouch: Keycloak med client_id "app-front" og klartekst-password (ikke MD5).
     * Den JWT virker direkte på human/user/read og human/smarthome/read for mange konti.
     */
    async _fetchAppFrontToken() {
        const tokenUrl = 'https://auth.e3.lvi.eu/realms/purmo/protocol/openid-connect/token';
        const tokenResponse = await this._authFetch(tokenUrl, {
            method: 'POST',
            headers: {
                'Accept': 'application/json',
                'Content-Type': 'application/x-www-form-urlencoded',
                'Origin': 'https://e3.lvi.eu',
                'Referer': 'https://e3.lvi.eu/',
            },
            body: new URLSearchParams({
                grant_type: 'password',
                client_id: 'app-front',
                username: this.email,
                password: this.password,
            }).toString(),
        });

        const tokenText = await tokenResponse.text();
        let tokenData;
        try {
            tokenData = JSON.parse(tokenText);
        } catch (e) {
            throw new Error('app-front: ugyldig JSON fra token-endpoint');
        }

        if (!tokenResponse.ok || tokenData.error) {
            throw new Error(tokenData.error_description || tokenData.error || `app-front token HTTP ${tokenResponse.status}`);
        }
        if (!tokenData.access_token) {
            throw new Error('app-front: mangler access_token');
        }
        return tokenData.access_token;
    }

    async _ensureAppFrontToken() {
        if (this.appFrontAccessToken) {
            return;
        }
        if (!this.email || !this.password) {
            return;
        }
        try {
            this.appFrontAccessToken = await this._fetchAppFrontToken();
            this.homey.log('_ensureAppFrontToken: app-front JWT hentet');
        } catch (e) {
            this.homey.log('_ensureAppFrontToken:', e.message || e);
        }
    }

    async convertProgram(program) {
        try {
            // First try server-side conversion
            const response = await fetch(`${this.baseUrl}/program/convert`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'Authorization': `Bearer ${this.token}`
                },
                body: new URLSearchParams({
                    'program': program,
                    'lang': this.lang || 'da_DA',
                    'device_id': this.deviceId || '',
                    'width': '278',
                    'now': Math.floor(Date.now() / 1000).toString()
                })
            });

            if (!response.ok) {
                throw new Error(`HTTP error! status: ${response.status}`);
            }

            const data = await response.json();
            if (data.code?.code === '1' && data.data?.program) {
                return data.data.program;
            }

            // If server-side fails, try local decoding
            const decodedProgram = this.decodeProgram(program);
            if (decodedProgram) {
                return {
                    0: { label: 'Sunday', nice: this.formatProgramDay(decodedProgram[0]) },
                    1: { label: 'Monday', nice: this.formatProgramDay(decodedProgram[1]) },
                    2: { label: 'Tuesday', nice: this.formatProgramDay(decodedProgram[2]) },
                    3: { label: 'Wednesday', nice: this.formatProgramDay(decodedProgram[3]) },
                    4: { label: 'Thursday', nice: this.formatProgramDay(decodedProgram[4]) },
                    5: { label: 'Friday', nice: this.formatProgramDay(decodedProgram[5]) },
                    6: { label: 'Saturday', nice: this.formatProgramDay(decodedProgram[6]) }
                };
            }

            throw new Error('Failed to decode program');
        } catch (error) {
            console.error('Convert program error:', error);
            return null;
        }
    }

    formatProgramDay(daySchedule) {
        const result = {};
        daySchedule.forEach((period, index) => {
            const [hours, minutes] = period.start.split(':').map(Number);
            const startSecs = hours * 3600 + minutes * 60;
            let endSecs;
            if (index < daySchedule.length - 1) {
                const [nextHours, nextMinutes] = daySchedule[index + 1].start.split(':').map(Number);
                endSecs = nextHours * 3600 + nextMinutes * 60;
            } else {
                endSecs = 24 * 3600;
            }
            
            result[index] = {
                start: period.start,
                end: index < daySchedule.length - 1 ? daySchedule[index + 1].start : '00:00',
                value: period.mode.toLowerCase(),
                timeDiffSec: endSecs - startSecs,
                timeDiffSecMidnight: startSecs
            };
        });
        return result;
    }

    decodeProgram(programString) {
        // Each character represents 15 minutes
        // '0' = Eco mode, '5' = Comfort mode
        const minutesPerSlot = 15;
        const slotsPerHour = 4;
        const hoursPerDay = 24;
        const daysPerWeek = 7;
        const schedule = [];

        // Process each day
        for (let day = 0; day < daysPerWeek; day++) {
            const daySchedule = [];
            const startIndex = day * hoursPerDay * slotsPerHour;
            let currentMode = null;
            let startSlot = 0;

            // Process each slot in the day
            for (let slot = 0; slot <= hoursPerDay * slotsPerHour; slot++) {
                const index = startIndex + slot;
                const mode = slot < hoursPerDay * slotsPerHour ? programString[index] === '5' ? 'Comfort' : 'Eco' : null;

                if (mode !== currentMode) {
                    if (currentMode !== null) {
                        daySchedule.push({
                            start: this.formatTime(startSlot * minutesPerSlot),
                            mode: currentMode
                        });
                    }
                    currentMode = mode;
                    startSlot = slot;
                }
            }

            schedule.push(daySchedule);
        }

        return schedule;
    }

    formatTime(minutes) {
        const hours = Math.floor(minutes / 60);
        const mins = minutes % 60;
        return `${hours.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}`;
    }
}

module.exports = E3Api;
module.exports.BOOST_MIN_SECONDS = BOOST_MIN_SECONDS;
module.exports.BOOST_MAX_SECONDS = BOOST_MAX_SECONDS;
