'use strict';

/**
 * Ét sted for login og token for hele LVI-kontoen (A3 i PROJECT.md).
 *
 * Konto (e-mail + adgangskode) og session (tokens + udløbstider + smarthome-id) gemmes i
 * app-indstillinger, så appen ikke logger ind forfra ved hver genstart. Rækkefølgen er:
 * gyldigt gemt access token → refresh token → password-grant.
 */

const ACCOUNT_KEY = 'account';
const SESSION_KEY = 'session';
/** Forny så lang tid før access token udløber */
const EXPIRY_MARGIN_MS = 60 * 1000;

class SessionManager {
    /**
     * @param {object} options
     * @param {import('./e3api')} options.api
     * @param {{ get(key: string): any, set(key: string, value: any): void }} options.settings  fx this.homey.settings
     */
    constructor({ api, settings, log, error }) {
        this.api = api;
        this.settings = settings;
        this.log = log || console.log;
        this.error = error || console.error;
        this._inFlight = null;
        this._lastSaved = null;
        api.onSessionChanged = () => this._saveSession();
    }

    /** Indlæs gemt konto og session (kaldes i app.onInit) */
    restore() {
        const account = this.getAccount();
        if (!account) {
            this.log('Session: ingen gemt konto endnu');
            return;
        }
        this.api.email = account.email;
        this.api.password = account.password;

        const session = this.settings.get(SESSION_KEY);
        if (session && session.email === account.email) {
            this.api.restoreSession(session);
            this._lastSaved = JSON.stringify(session);
            this.log('Session: gemt session indlæst', this._describe());
        } else {
            this.log('Session: gemt konto fundet, men ingen gemt session');
        }
    }

    getAccount() {
        const account = this.settings.get(ACCOUNT_KEY);
        return account && account.email && account.password ? account : null;
    }

    _setAccount(email, password) {
        const current = this.getAccount();
        if (current && current.email !== email) {
            this.log('Session: ny konto — kasserer gammel session');
            this.api.clearSession();
        }
        this.settings.set(ACCOUNT_KEY, { email, password });
        this.api.email = email;
        this.api.password = password;
    }

    /**
     * Login fra parringen. Kontoen gemmes først, når login er lykkedes.
     */
    async loginWithCredentials(email, password) {
        const current = this.getAccount();
        if (!current || current.email !== email) {
            this.api.clearSession();
        }
        this.api.email = email;
        this.api.password = password;
        await this.api.loginPairingQuick();
        this._setAccount(email, password);
        this._saveSession();
        return this.api;
    }

    /**
     * Sørg for en gyldig session. Bruges af alle enheder og parringen; samtidige kald deler ét forløb.
     * @param {{ email?: string, password?: string }} [fallbackAccount]  login fra enhedens store
     *        (migrering fra før A3: kopieres til app-indstillinger, hvis der ikke er en konto)
     */
    async ensureSession(fallbackAccount) {
        if (this._inFlight) {
            return this._inFlight;
        }
        this._inFlight = this._ensureSession(fallbackAccount);
        try {
            return await this._inFlight;
        } finally {
            this._inFlight = null;
        }
    }

    async _ensureSession(fallbackAccount) {
        if (!this.getAccount() && fallbackAccount && fallbackAccount.email && fallbackAccount.password) {
            this.log('Session: flytter login fra enhedens store til app-indstillinger');
            this._setAccount(fallbackAccount.email, fallbackAccount.password);
        }

        const account = this.getAccount();
        if (!account) {
            const err = new Error('Manglende loginoplysninger – log ind igen via "Tilføj enhed" med dit CleverTouch-login.');
            err.code = SessionManager.NO_ACCOUNT;
            throw err;
        }
        if (this.api.email !== account.email) {
            this.api.clearSession();
        }
        this.api.email = account.email;
        this.api.password = account.password;

        const api = this.api;
        if (api.hasValidAccessToken(EXPIRY_MARGIN_MS)) {
            // Gyldigt token i hukommelsen eller fra gemt session – intet netværkskald
        } else if (api.hasValidRefreshToken(EXPIRY_MARGIN_MS)) {
            this.log('Session: access token udløber — fornyer med refresh token');
            // Falder selv tilbage til password-grant, hvis refresh afvises
            await api.refreshAccessToken();
        } else {
            this.log('Session: ingen gyldig session — logger ind');
            await api.loginPairingQuick();
        }

        await api.ensureSmarthomeId();
        this._saveSession();
        return api;
    }

    _saveSession() {
        try {
            const snapshot = this.api.getSessionSnapshot();
            const json = JSON.stringify(snapshot);
            if (json === this._lastSaved) {
                return;
            }
            this.settings.set(SESSION_KEY, snapshot);
            this._lastSaved = json;
            this.log('Session: gemt', this._describe());
        } catch (e) {
            this.error('Session: kunne ikke gemme:', e.message || e);
        }
    }

    /** Til log – kun udløbstider, aldrig tokens */
    _describe() {
        const fmt = (ms) => (ms == null ? 'ukendt' : new Date(ms).toISOString());
        return {
            accessTokenExpiresAt: fmt(this.api.accessTokenExpiresAt),
            refreshTokenExpiresAt: fmt(this.api.refreshTokenExpiresAt),
            smarthomeId: this.api.smarthomeId ? 'fundet' : 'mangler',
        };
    }
}

SessionManager.ACCOUNT_KEY = ACCOUNT_KEY;
SessionManager.NO_ACCOUNT = 'NO_ACCOUNT';
SessionManager.SESSION_KEY = SESSION_KEY;
SessionManager.EXPIRY_MARGIN_MS = EXPIRY_MARGIN_MS;

module.exports = SessionManager;
