'use strict';

const Homey = require('homey');
const flowCards = require('../../lib/flow-cards');

const {
    GV_COMFORT,
    GV_OFF,
    GV_ECO,
    GV_FROST,
    GV_BOOST,
    GV_PROGRAM_COMFORT,
    GV_PROGRAM,
    GV_PROGRAM_BOOST,
    GV_TO_CONSIGNE,
    SEMANTIC_TO_GV,
    canonicalGvModeString,
    isGvOff,
    isGvProgram,
    pickerIdForGv,
    normalizeHeatingModePickerValue,
} = require('../../lib/modes');
const {
    PERIOD_ECO,
    PERIOD_TO_GV,
    PERIOD_TO_CONSIGNE,
    activeProgramPeriod,
    periodFromGvMode,
} = require('../../lib/program');
const { BOOST_MIN_SECONDS } = require('../../lib/e3api');
const boostHang = require('../../lib/boost-hang');
const pendingTarget = require('../../lib/pending-target');
const logSafe = require('../../lib/log-safe');

/** Programskemaet (convert_program) hentes igen efter så lang tid; perioden beregnes ved hver poll. */
const PROGRAM_REFRESH_MS = 15 * 60 * 1000;

/**
 * Efter en ændring fra Homey kan LVI's smarthome/read være op til ca. 1 min forsinket.
 * Så længe viser Homey brugerens valg, medmindre LVI allerede melder det samme. Lidt over 2 poll-runder.
 */
const PENDING_MODE_MS = 150000;

/** LVI on_off: '0' = slukket — opdateres ofte før/synkront med gv_mode ved skift fra web/app. */
function isLvOnOffFieldOff(device) {
    if (!device) return false;
    const o = device.on_off;
    if (o === null || o === undefined || o === '') {
        return false;
    }
    const os = String(o).trim().toLowerCase();
    return os === '0' || os === 'false';
}

/**
 * True når enheden er slukket: gv_mode 1/14 eller on_off 0.
 * Web kan nå at sætte on_off før gv_mode er opdateret i smarthome/read — ellers viser Homey komfort/22 i kort tid.
 */
function isLvDeviceOff(device) {
    if (!device) return false;
    if (isLvOnOffFieldOff(device)) {
        return true;
    }
    return isGvOff(device.gv_mode);
}

/**
 * smarthome/read: `general_mode` på data-roden — '0' = globalt sluk (som web / CleverTouch).
 * `gv_mode` per enhed kan være udsynket (fx stadig komfort); til **visning** i Homey respekteres global sluk medmindre kort UI-lås efter brugerhandling.
 */
function isSmarthomeGeneralOff(smarthomeData) {
    if (!smarthomeData || smarthomeData.general_mode == null || smarthomeData.general_mode === '') {
        return false;
    }
    const g = String(smarthomeData.general_mode).trim().toLowerCase();
    return g === '0' || g === 'false';
}

/**
 * Kører boost-timeren? Kun et svar, hvis read har feltet `date_start_boost` (sat og ikke 'null').
 * LVI's read har ikke feltet (A2d, 2026-12-06): webappen sætter det kun lokalt, og E3-boksen kører
 * timeren alligevel. I praksis returneres undefined, og kalderen bruger time_boost > 0.
 * `time_boost` alene beviser intet — LVI beholder den gemte varighed (fx 6840) også uden for boost.
 * undefined = feltet findes ikke i read (så ved vi det ikke).
 */
function boostTimerRunning(device) {
    if (!device || !Object.prototype.hasOwnProperty.call(device, 'date_start_boost')) {
        return undefined;
    }
    const v = device.date_start_boost;
    return v != null && v !== '' && String(v).trim().toLowerCase() !== 'null';
}

/** Samme maks som CleverTouch/web: 43 dage, 23 timer, 59 minutter. */
const BOOST_MAX_SECONDS = 43 * 86400 + 23 * 3600 + 59 * 60;
/** Max resterende boost i minutter (matcher BOOST_MAX_SECONDS). */
const BOOST_MAX_MINUTES = Math.floor(BOOST_MAX_SECONDS / 60);
/** Boost-varighed fra tilstandsvælgeren, når hverken skyderne eller LVI har en varighed. */
const DEFAULT_BOOST_SECONDS = 3600;

/** LVI time_boost (sekunder) → dage/timer/min (0–43 / 0–23 / 0–59). */
function splitSecondsToDhm(totalSec) {
    let s = Math.max(0, Math.floor(Number(totalSec) || 0));
    s = Math.min(s, BOOST_MAX_SECONDS);
    const totalMin = Math.floor(s / 60);
    const days = Math.floor(totalMin / 1440);
    let m = totalMin % 1440;
    const hours = Math.floor(m / 60);
    const minutes = m % 60;
    return { days, hours, minutes };
}

/**
 * LVI heating_up: typisk '1'/'0'; kan også være tal eller streng.
 * Under PWM kan den være 0 selv om radiatoren «varmer» i boost — se heating_state nedenfor.
 */
function isLvHeatingUpRaw(device) {
    if (!device || device.heating_up == null || device.heating_up === '') {
        return false;
    }
    const v = device.heating_up;
    if (v === true || v === 1) {
        return true;
    }
    const s = String(v).trim().toLowerCase();
    return s === '1' || s === 'true';
}

/** Homey-felter → sekunder til setBoost (API). */
function dhmToSeconds(days, hours, minutes) {
    const d = Math.max(0, Math.min(43, Math.round(Number(days) || 0)));
    const h = Math.max(0, Math.min(23, Math.round(Number(hours) || 0)));
    const min = Math.max(0, Math.min(59, Math.round(Number(minutes) || 0)));
    const sec = d * 86400 + h * 3600 + min * 60;
    return Math.min(Math.max(0, sec), BOOST_MAX_SECONDS);
}

/** Visningsværdi °C for target (0,5 °C-grid + undgå 22,499999 → "22,5" når LVI egentlig er 22,0) */
function roundTargetTempForHomeyUi(c) {
    if (c == null || Number.isNaN(c)) {
        return c;
    }
    return Math.round(c * 2) / 2;
}

class YaliDigitalDevice extends Homey.Device {

    /**
     * LVI E3: API-heltal T → °C er (T - 320) / 18 (ikke T/10). Se e3api.deciCelsiusToCelsius.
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

    /** °C → API-heltal: round(18 * °C + 320) */
    celsiusToDeciCelsius(celsius) {
        if (celsius === undefined || celsius === null || celsius === '') {
            return null;
        }
        const parsed = parseFloat(celsius);
        if (isNaN(parsed)) {
            return null;
        }
        return Math.round(18 * parsed + 320);
    }

    async onInit() {
        this.log('YaliDigital device has been initialized');

        /**
         * Efter bruger ændrer onoff/heating_mode: forventet heating_mode-id, indtil LVI's read melder det samme
         * eller PENDING_MODE_MS udløber. Forhindrer at forældet smarthome/read overskriver valget i Homey.
         */
        this._pendingPickerId = null;
        this._pendingUntil = 0;
        /** LVI's time_boost (sek.) fra seneste poll — LVI beholder den også uden for boost */
        this._lastReadTimeBoostSec = 0;
        /** Enhedens række fra seneste poll (smarthome/read) */
        this._lastDeviceRow = null;
        /** Ugeskema fra convert_program (dag 0 = søndag) og hvornår det blev hentet */
        this._program = null;
        this._programFetchedAt = 0;
        this._boostPartsFromPoll = false;
        this._boostApplyTimer = null;
        /** Tilstand, Homey viser i stedet for et hængende boost (A2d), ellers null */
        this._boostHangDisplayMode = null;
        /** Ny måltemperatur fra Homey, som holdes, indtil LVI's read viser den (A10), ellers null */
        this._pendingTarget = null;

        // Initialize capabilities with default values
        if (!this.hasCapability('measure_temperature')) {
            await this.addCapability('measure_temperature');
        }
        if (!this.hasCapability('target_temperature')) {
            await this.addCapability('target_temperature');
        }
        if (!this.hasCapability('heating_mode')) {
            await this.addCapability('heating_mode');
        }
        if (!this.hasCapability('heating_state')) {
            await this.addCapability('heating_state');
        }
        if (this.hasCapability('boost_time')) {
            try {
                await this.removeCapability('boost_time');
            } catch (e) {
                this.log('Kunne ikke fjerne gammel boost_time:', e && e.message);
            }
        }
        /** Tidligere string-capability → number (minutter) */
        if (this.getSetting('boost_remaining_number_type') !== true) {
            if (this.hasCapability('boost_remaining')) {
                try {
                    await this.removeCapability('boost_remaining');
                } catch (e) {
                    this.log('Kunne ikke fjerne gammel boost_remaining (migration):', e && e.message);
                }
            }
            await this.setSettings({ boost_remaining_number_type: true });
        }
        for (const cap of ['boost_days', 'boost_hours', 'boost_minutes', 'boost_remaining']) {
            if (!this.hasCapability(cap)) {
                await this.addCapability(cap);
            }
        }
        if (!this.hasCapability('onoff')) {
            await this.addCapability('onoff');
        }

        // Register capability listeners
        this.registerCapabilityListener('target_temperature', this.onCapabilityTargetTemperature.bind(this));
        this.registerCapabilityListener('heating_mode', this.onCapabilityHeatingMode.bind(this));
        this.registerCapabilityListener('boost_days', this.onCapabilityBoostDurationPart.bind(this));
        this.registerCapabilityListener('boost_hours', this.onCapabilityBoostDurationPart.bind(this));
        this.registerCapabilityListener('boost_minutes', this.onCapabilityBoostDurationPart.bind(this));
        this.registerCapabilityListener('onoff', this.onCapabilityOnoff.bind(this));

        await this.initializeInsights();

        // Try to login and update device state
        try {
            try {
                await this._ensureSession();
            } catch (err) {
                this.error('Login ved start fejlede:', err && err.message);
                if (err && err.code === 'NO_ACCOUNT') {
                    await this.setUnavailable(this.homey.__('device.login_required')).catch(() => {});
                }
            }

            // Fælles læsning for alle radiatorer (A5b): få hvert svar, og læs nu (samles med de andre)
            this._pollerId = this._pollerKey();
            this.homey.app.poller.register(this._pollerId, (response) => this._applySmarthomeResponse(response));
            try {
                await this.homey.app.poller.refresh();
            } catch (error) {
                this.error('Initial state update failed:', error);
                // Don't rethrow - let device initialize anyway
            }
        } catch (error) {
            this.error('Failed to initialize device:', error);
            // Don't rethrow - let device initialize anyway
        }
    }

    /**
     * Nøgle i den fælles læsning: Homeys unikke enheds-id (data.id), ikke store.deviceId.
     * To Homey-enheder for samme radiator må ikke dele nøgle (A7). For parrede enheder er data.id = id_device.
     */
    _pollerKey() {
        return String(this.getData().id);
    }

    _stopPolling() {
        if (this._pollerId != null) {
            this.homey.app.poller.unregister(this._pollerId);
            this._pollerId = null;
        }
        if (this._boostApplyTimer != null) {
            clearTimeout(this._boostApplyTimer);
            this._boostApplyTimer = null;
        }
    }

    async onDeleted() {
        this._stopPolling();
    }

    async onUninit() {
        this._stopPolling();
    }

    /**
     * Login og token styres samlet for kontoen i app.js (lib/session-manager.js): gemt token →
     * refresh token → loginPairingQuick. Enhedens store-login bruges kun til at flytte login til
     * app-indstillinger første gang (fjernes i A3b).
     */
    async _ensureSession() {
        const email = await this.getStoreValue('email');
        const password = await this.getStoreValue('password');
        const deviceId = this.getStoreValue('deviceId');
        const api = await this.homey.app.ensureSession({ email, password });
        if (deviceId) {
            api.setDeviceToken(deviceId, api.token, api.smarthomeId);
        }
    }

    async _resolveSmarthomeId(api, deviceId) {
        let sid = api.getSmarthomeIdForDevice(deviceId);
        if (!sid) {
            await api.ensureSmarthomeId();
            sid = api.getSmarthomeIdForDevice(deviceId) || api.smarthomeId;
        }
        if (sid && deviceId) {
            api.setDeviceToken(deviceId, api.token, String(sid));
        }
        return sid ? String(sid) : null;
    }

    /**
     * LVI returnerer ofte enheder kun under zones[].devices; data.devices kan være tom.
     */
    _findDeviceInSmarthomeData(data, deviceId) {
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
                    return {
                        ...dev,
                        zone_label: dev.zone_label || z.zone_label,
                    };
                }
            }
        }
        return null;
    }

    /** Enhedens aktuelle række fra smarthome/read. Kaster ved LVI-fejl. */
    async _readDeviceRow(api, deviceId) {
        const smarthomeId = await this._resolveSmarthomeId(api, deviceId);
        if (!smarthomeId) {
            throw new Error('smarthome_id mangler');
        }
        const response = await api.makeRequest('/smarthome/read/', {
            'context': '1',
            'smarthome_id': smarthomeId,
            'id_device': deviceId,
            'lang': 'da_DA',
            'peremption': '15000'
        });
        const device = response && response.data ? this._findDeviceInSmarthomeData(response.data, deviceId) : null;
        if (!device) {
            throw new Error(`Enheden blev ikke fundet i LVI's data (code=${JSON.stringify(response && response.code)})`);
        }
        this._lastDeviceRow = device;
        return device;
    }

    /**
     * Aktiv program-periode ('comfort' | 'eco' | 'booster') som CleverTouch-webappen: ud fra ugeskemaet
     * (convert_program) og klokkeslættet i Homeys tidszone. Kan skemaet ikke hentes, bruges gv_mode fra read
     * (8 komfort, 11 eco), ellers eco.
     */
    async _activeProgramPeriod(api, device, { refresh = false } = {}) {
        const now = Date.now();
        // refresh: frisk skema ved skift til program (beslutning 2026-11-24)
        if (refresh || !this._program || now - this._programFetchedAt > PROGRAM_REFRESH_MS) {
            try {
                this._program = await api.getProgram(device.id);
                this._programFetchedAt = now;
                this.log('Programskema hentet (convert_program)');
            } catch (error) {
                this.error('Programskema kunne ikke hentes — bruger gv_mode:', error && error.message);
            }
        }
        const timeZone = this.homey.clock.getTimezone();
        const fromSchedule = this._program ? activeProgramPeriod(this._program, new Date(now), timeZone) : null;
        const fromRead = periodFromGvMode(device.gv_mode);
        if (fromSchedule && fromRead && fromSchedule !== fromRead) {
            this.log(`Program: skemaet siger ${fromSchedule}, read gv_mode=${device.gv_mode} (${fromRead}) — bruger skemaet (${timeZone})`);
        }
        return fromSchedule || fromRead || PERIOD_ECO;
    }

    /** Står enheden i boost ifølge `device` (read), stoppes timeren først (time_boost=0), som webappen gør. */
    async _stopBoostIfActive(api, deviceId, device) {
        if (!device || canonicalGvModeString(device.gv_mode) !== GV_BOOST) {
            return;
        }
        this.log('Forlader boost: stopBoost (time_boost=0) før næste tilstand');
        await api.stopBoost(deviceId);
    }

    /** Husk brugerens valg (heating_mode-id), så forældede reads ikke overskriver det i Homey. */
    _setPendingMode(pickerId) {
        this._pendingPickerId = pickerId;
        this._pendingUntil = Date.now() + PENDING_MODE_MS;
        // En holdt måltemperatur hører til den gamle tilstand (A10)
        this._pendingTarget = null;
    }

    /** Kommandoen fejlede — næste poll skal vise LVI's værdi igen. */
    _clearPendingMode() {
        this._pendingPickerId = null;
        this._pendingUntil = 0;
    }

    /** Gem tilstanden for hængende boost i store, kun når den er ændret */
    async _saveBoostHangState(state) {
        const before = JSON.stringify(boostHang.normalizeState(this.getStoreValue(boostHang.STORE_KEY)));
        if (JSON.stringify(state) !== before) {
            await this.setStoreValue(boostHang.STORE_KEY, state);
        }
    }

    /** Homeys setBoost lykkedes: et hængende boost bagefter må Homey selv rette (A2d) */
    async _markBoostFromHomey() {
        try {
            const state = boostHang.markBoostFromHomey(this.getStoreValue(boostHang.STORE_KEY), Date.now());
            await this._saveBoostHangState(state);
        } catch (error) {
            this.error('Kunne ikke gemme "boost fra Homey":', error && error.message);
        }
    }

    /**
     * Én poll af hængende boost (lib/boost-hang.js). Fejl her må aldrig stoppe pollingen:
     * så vises LVI's værdi som før.
     */
    async _evaluateBoostHang(read) {
        try {
            const result = boostHang.evaluatePoll(this.getStoreValue(boostHang.STORE_KEY), read, Date.now());
            let { state } = result;
            if (!read.waiting) {
                this._boostHangDisplayMode = result.action === boostHang.ACTION_NONE ? null : result.mode;
            }
            if (result.action === boostHang.ACTION_RESTORE) {
                state = boostHang.countRestoreAttempt(state);
                this.log(`Hængende boost (${result.reason}): sender ${result.mode}, forsøg ${state.restoreAttempts}/${boostHang.MAX_RESTORE_ATTEMPTS}`);
                // Efter denne poll, så skrivningen ikke blander sig i den igangværende opdatering
                this.homey.setTimeout(() => {
                    this._restoreAfterBoostHang(result.mode);
                }, 0);
            } else if (result.action === boostHang.ACTION_DISPLAY) {
                this.log(`Hængende boost (${result.reason}): skyen viser boost, Homey viser ${result.mode} og sender intet`);
            } else if (read.isBoost && result.reason !== 'boost kører') {
                this.log(`Hængende boost: ${result.reason}`);
            }
            await this._saveBoostHangState(state);
            return result;
        } catch (error) {
            this.error('Hængende boost: evaluering fejlede, viser LVI\'s værdi:', error && error.message);
            return { action: boostHang.ACTION_NONE, mode: null, reason: 'fejl' };
        }
    }

    /** Ret skyen efter et hængende boost fra Homey: send tilstanden fra før boostet som et valg i Homey */
    async _restoreAfterBoostHang(pickerId) {
        try {
            await this.onCapabilityHeatingMode(pickerId);
            this.log(`Hængende boost: ${pickerId} sendt til LVI`);
        } catch (error) {
            // Prøves igen ved en senere poll (højst MAX_RESTORE_ATTEMPTS i alt)
            this.error(`Hængende boost: kunne ikke sende ${pickerId}:`, error && error.message);
        }
    }

    /**
     * True mens LVI's read endnu ikke viser brugerens valg (og ventetiden ikke er udløbet) — så skal poll ikke
     * opdatere onoff/heating_mode/target_temperature. Rydder ventetilstanden, når read matcher eller tiden er gået.
     */
    _isWaitingForPendingMode(apiPickerId, rawGvMode) {
        if (!this._pendingPickerId) {
            return false;
        }
        const expected = this._pendingPickerId;
        if (apiPickerId === expected) {
            this.log(`Poll: LVI bekræfter ${expected} (gv=${rawGvMode})`);
            this._pendingPickerId = null;
            return false;
        }
        if (Date.now() >= this._pendingUntil) {
            this.error(`Poll: LVI viser stadig ${apiPickerId} (gv=${rawGvMode}) efter ${PENDING_MODE_MS / 1000}s — forventede ${expected}; viser LVI's værdi`);
            this._pendingPickerId = null;
            return false;
        }
        this.log(`Poll: venter på LVI — forventer ${expected}, read viser ${apiPickerId} (gv=${rawGvMode}); beholder Homey-visning`);
        return true;
    }

    /**
     * Efter en ændring fra Homey: læs igen (fælles for alle radiatorer, A5b) og læs hvert minut
     * de næste 3 min, så ændringen når at blive bekræftet.
     */
    async updateDeviceState() {
        const poller = this.homey.app.poller;
        poller.nudge();
        await poller.refresh();
    }

    /**
     * Ét svar fra den fælles smarthome/read (hele boligen) → denne radiators capabilities.
     * Kaldes af lib/shared-poller.js; kaster ikke ved midlertidige fejl.
     */
    async _applySmarthomeResponse(response) {
        try {
            const api = this.homey.app.getApi();
            const deviceId = this.getStoreValue('deviceId');

            if (!deviceId) {
                throw new Error('Device ID not found in store');
            }

            // Check if response is valid
            if (!response) {
                throw new Error('Empty response from API');
            }

            // Check for error flag in response
            if (response.error) {
                this.error(`API error: ${response.message}`);
                
                // If it's a database error, we'll retry later
                if (response.errorType === 'database') {
                    this.error('Database error from API, will retry later');
                    await this.setAvailable().catch(() => {});
                    return;
                }
                
                // For other errors, we might want to handle them differently
                throw new Error(`API error: ${response.message}`);
            }

            // Handle database error (old format)
            if (response.code && response.code.code === '7' && response.code.key === 'ERR_DB') {
                this.error('Database error from API, will retry later');
                await this.setAvailable().catch(() => {});
                return;
            }

            // Check if data exists
            if (!response.data) {
                throw new Error('No data in API response');
            }

            const device = this._findDeviceInSmarthomeData(response.data, deviceId);

            if (!device) {
                throw new Error('Device not found in response (hverken data.devices eller zones)');
            }

            // Fx efter "Log ind igen" (manglende konto): læsningen virker igen
            if (!this.getAvailable()) {
                await this.setAvailable().catch(() => {});
            }

            this.log('Device data:', logSafe.deviceSummary(device));
            this._lastDeviceRow = device;

            const rawGvMode = canonicalGvModeString(device.gv_mode);
            const deviceIsOff = isLvDeviceOff(device);
            const mode = deviceIsOff ? GV_OFF : rawGvMode;
            const generalOff = isSmarthomeGeneralOff(response.data);
            /**
             * VIGTIGT: Vi styrer per-enhed. `general_mode` kan være 0 selv om zoner stadig returnerer gv_mode=0 (Komfort) i read.
             * Hvis vi tvinger Off her, ender Homey med at vise Off/— selv når zonen er Komfort i CleverTouch/Web.
             */
            if (generalOff && !isGvOff(rawGvMode)) {
                this.log(
                    'Poll: general_mode=0 (global) men enhed gv_mode=',
                    rawGvMode,
                    '— ignoreret for Homey (viser per-enhed)'
                );
            }

            if (isLvOnOffFieldOff(device) && !isGvOff(rawGvMode)) {
                this.log(
                    'Poll: on_off melder slukket men gv_mode er endnu',
                    rawGvMode,
                    '— Homey viser Off + rumtemp som setpoint (matcher CleverTouch --.-)'
                );
            }

            const readTimeBoost = parseInt(String(device.time_boost != null ? device.time_boost : '').trim(), 10);
            if (!Number.isNaN(readTimeBoost)) {
                this._lastReadTimeBoostSec = readTimeBoost;
            }

            const apiPickerId = pickerIdForGv(mode);
            const skipUiFromPoll = this._isWaitingForPendingMode(apiPickerId, rawGvMode);

            /**
             * Hængende boost (A2d): boksen er færdig, men skyen viser stadig boost. Homey viser da tilstanden
             * fra før boostet (displayMode) og sender den kun, hvis boostet blev startet fra Homey.
             */
            const hang = await this._evaluateBoostHang({
                isBoost: mode === GV_BOOST,
                timeBoost: readTimeBoost,
                pickerId: apiPickerId,
                waiting: skipUiFromPoll,
            });
            const displayMode = hang.action === boostHang.ACTION_NONE ? mode : SEMANTIC_TO_GV[hang.mode];
            const displayPickerId = pickerIdForGv(displayMode);

            this.log('Temperaturfelter (LVI / test-api bruger temperature_air):', {
                temperature_air: device.temperature_air,
                temp_ambient: device.temp_ambient,
                gv_mode: device.gv_mode,
                gv_mode_raw: rawGvMode,
                nv_mode: device.nv_mode,
                general_mode: response.data.general_mode,
                generalOff,
                time_boost: device.time_boost,
                date_start_boost: device.date_start_boost,
                on_off: device.on_off,
                heating_up: device.heating_up,
                effectiveOff: isGvOff(mode),
                effectiveMode: mode,
                displayMode,
                boostHang: hang.action,
                pendingPickerId: this._pendingPickerId,
            });

            let temperatureValue = null;
            if (device.temperature_air !== undefined && device.temperature_air !== null && device.temperature_air !== '') {
                temperatureValue = device.temperature_air;
            } else if (device.temp_ambient) {
                temperatureValue = device.temp_ambient;
            } else if (device.temp_ext) {
                temperatureValue = device.temp_ext;
            } else if (device.temp_consigne) {
                temperatureValue = device.temp_consigne;
            }

            /** Rumtemperatur °C — target_temperature når slukket sættes til null (ikke kopi af denne) */
            let currentTempC = null;
            if (temperatureValue !== null) {
                currentTempC = this.deciCelsiusToCelsius(parseInt(temperatureValue, 10));
                this.log('Setting current temperature:', currentTempC);
                await this.setCapabilityValue('measure_temperature', currentTempC);
                this.updateInsight('measure_temperature', currentTempC);
            } else {
                this.error('Ingen rumtemperatur (temperature_air/temp_*). Felter:', Object.keys(device).filter(k => k.includes('temp') || k.includes('air')));
            }

            let targetTemp;

            /** Slukket: ingen numerisk setpoint — null giver typisk «—» i Homey (som CleverTouch --.-), ikke samme tal som rum. */
            if (isGvOff(displayMode)) {
                targetTemp = null;
            } else switch (displayMode) {
                case GV_COMFORT:
                    if (device.consigne_confort) {
                        targetTemp = this.deciCelsiusToCelsius(parseInt(device.consigne_confort, 10));
                    }
                    break;
                case GV_ECO:
                    if (device.consigne_eco) {
                        targetTemp = this.deciCelsiusToCelsius(parseInt(device.consigne_eco, 10));
                    }
                    break;
                case GV_FROST:
                    if (device.consigne_hg) {
                        targetTemp = this.deciCelsiusToCelsius(parseInt(device.consigne_hg, 10));
                    }
                    break;
                case GV_BOOST:
                    if (device.consigne_boost) {
                        targetTemp = this.deciCelsiusToCelsius(parseInt(device.consigne_boost, 10));
                    }
                    break;
                case GV_PROGRAM_COMFORT:
                case GV_PROGRAM:
                case GV_PROGRAM_BOOST: {
                    /** Den aktive periodes temperatur, som CleverTouch viser den (A2b) */
                    const period = await this._activeProgramPeriod(api, device);
                    const field = PERIOD_TO_CONSIGNE[period];
                    if (device[field] != null && device[field] !== '') {
                        targetTemp = this.deciCelsiusToCelsius(parseInt(String(device[field]).trim(), 10));
                    }
                    this.log('program target: periode=', period, field, '→ °C:', targetTemp);
                    break;
                }
                default:
                    if (device.consigne_manuel) {
                        targetTemp = this.deciCelsiusToCelsius(parseInt(device.consigne_manuel, 10));
                    } else if (device.consigne_confort) {
                        targetTemp = this.deciCelsiusToCelsius(parseInt(device.consigne_confort, 10));
                    }
            }

            if (skipUiFromPoll) {
                /* Forældet read — måltemperaturen hører til den gamle tilstand */
            } else if (isGvOff(displayMode)) {
                this._pendingTarget = null;
                try {
                    await this.setCapabilityValue('target_temperature', null);
                    this.log('target_temperature (slukket → null, forvent «—» / tom setpoint i app)');
                } catch (e) {
                    this.log('target_temperature null ikke accepteret, fallback rumtemp:', e && e.message);
                    if (currentTempC != null && !Number.isNaN(currentTempC)) {
                        const tr = roundTargetTempForHomeyUi(currentTempC);
                        await this.setCapabilityValue('target_temperature', tr);
                        this.updateInsight('target_temperature', tr);
                    }
                }
            } else if (targetTemp !== undefined && targetTemp != null && !Number.isNaN(targetTemp)) {
                const tr = roundTargetTempForHomeyUi(targetTemp);
                // A10: en ny måltemperatur fra Homey holdes, indtil read viser den (højst 150 s)
                const hold = pendingTarget.evaluate(this._pendingTarget, tr, Date.now());
                const held = this._pendingTarget;
                this._pendingTarget = hold.pending;
                if (hold.event === 'waiting') {
                    this.log(`Poll: venter på LVI — måltemperatur ${held.celsius} °C, read viser ${tr} °C; beholder Homey-visning`);
                } else {
                    if (hold.event === 'confirmed') {
                        this.log(`Poll: LVI bekræfter måltemperatur ${tr} °C`);
                    } else if (hold.event === 'expired') {
                        this.error(`Poll: LVI viser stadig ${tr} °C efter ${pendingTarget.HOLD_MS / 1000}s — forventede ${held.celsius} °C; viser LVI's værdi`);
                    }
                    this.log('target_temperature (aktiv consigne → °C):', tr);
                    await this.setCapabilityValue('target_temperature', tr);
                    this.updateInsight('target_temperature', tr);
                }
            }

            const boostSecForState =
                displayMode === GV_BOOST && device.time_boost != null && device.time_boost !== ''
                    ? parseInt(String(device.time_boost).trim(), 10)
                    : NaN;
            /** Mangler date_start_boost i read (det normale, se boostTimerRunning), bruges time_boost > 0 */
            const timerRunning = boostTimerRunning(device);
            if (displayMode === GV_BOOST && timerRunning === false) {
                this.log('Boost uden timer: gv_mode=4, men date_start_boost er tom — timeren er ikke startet');
            }
            const boostSessionActive =
                displayMode === GV_BOOST && !Number.isNaN(boostSecForState) && boostSecForState > 0 && timerRunning !== false;
            /** Ja hvis LVI siger relæ aktiv, eller aktiv boost med resttid (matcher ofte orange termostat-UI). Ved mode=0 aldrig sand (undgår orange ved global sluk). */
            const isHeating = !isGvOff(displayMode) && (isLvHeatingUpRaw(device) || boostSessionActive);
            await this.setCapabilityValue('heating_state', isHeating);

            this.log('heating_mode picker id fra gv_mode', mode, 'vist som', displayMode, '->', displayPickerId);

            if (boostSessionActive) {
                const sec = boostSecForState;
                const boostTimeMin = Math.round(sec / 60);
                const { days, hours, minutes } = splitSecondsToDhm(sec);
                this._boostPartsFromPoll = true;
                try {
                    if (this.hasCapability('boost_days')) {
                        await this.setCapabilityValue('boost_days', days);
                    }
                    if (this.hasCapability('boost_hours')) {
                        await this.setCapabilityValue('boost_hours', hours);
                    }
                    if (this.hasCapability('boost_minutes')) {
                        await this.setCapabilityValue('boost_minutes', minutes);
                    }
                } finally {
                    this._boostPartsFromPoll = false;
                }
                this.updateInsight('boost_time', boostTimeMin);
                if (this.hasCapability('boost_remaining')) {
                    const br = Math.max(0, Math.min(BOOST_MAX_MINUTES, Math.round(boostTimeMin)));
                    await this.setCapabilityValue('boost_remaining', br);
                }
            } else {
                this._boostPartsFromPoll = true;
                try {
                    if (this.hasCapability('boost_days')) {
                        await this.setCapabilityValue('boost_days', 0);
                    }
                    if (this.hasCapability('boost_hours')) {
                        await this.setCapabilityValue('boost_hours', 0);
                    }
                    if (this.hasCapability('boost_minutes')) {
                        await this.setCapabilityValue('boost_minutes', 0);
                    }
                } finally {
                    this._boostPartsFromPoll = false;
                }
                this.updateInsight('boost_time', 0);
                if (this.hasCapability('boost_remaining')) {
                    await this.setCapabilityValue('boost_remaining', 0);
                }
            }

            if (!skipUiFromPoll) {
                if (this.hasCapability('onoff')) {
                    await this.setCapabilityValue('onoff', !isGvOff(displayMode));
                }
                await this.setCapabilityValue('heating_mode', displayPickerId);
                // Mens Homey venter på LVI, kan read stadig vise den gamle tilstand → ingen Flow-triggere da.
                // Triggere følger det, Homey viser (også ved hængende boost, A2d).
                const boostRemainingMin = displayMode === GV_BOOST && device.time_boost
                    ? Math.round(parseInt(device.time_boost, 10) / 60) || 0
                    : 0;
                await this._handleFlowState({ mode: displayPickerId, heating: isHeating, boostRemaining: boostRemainingMin });
            }

            await this.setAvailable().catch(() => {});
        } catch (error) {
            this.error('Failed to update device state:', error);
            await this.setAvailable().catch(() => {});
            // Kast ikke fejlen videre - vi vil ikke stoppe polling ved midlertidige fejl
            // Men log den for debugging formål
        }
    }

    async onCapabilityTargetTemperature(value) {
        try {
            const api = this.homey.app.getApi();
            const deviceId = this.getStoreValue('deviceId');
            
            // Ensure value is a valid number
            if (typeof value !== 'number' || isNaN(value)) {
                throw new Error('Invalid temperature value');
            }

            this.log('Setting target temperature to:', value, '°C');

            await this._ensureSession();

            const smarthomeId = await this._resolveSmarthomeId(api, deviceId);
            if (!smarthomeId) {
                throw new Error('smarthome_id mangler');
            }

            // Get current device status
            const response = await api.makeRequest('/smarthome/read/', {
                'context': '1',
                'smarthome_id': smarthomeId,
                'id_device': deviceId,
                'lang': 'da_DA',
                'peremption': '15000'
            });

            // Log the full response for debugging
            this.log('API Response for target temperature:', logSafe.summary(response));

            // Check if response is valid
            if (!response) {
                throw new Error('Empty response from API');
            }

            // Check for error flag in response
            if (response.error) {
                this.error(`API error: ${response.message}`);
                
                // If it's a database error, we'll retry later
                if (response.errorType === 'database') {
                    this.error('Database error from API, will retry later');
                    return;
                }
                
                // For other errors, we might want to handle them differently
                throw new Error(`API error: ${response.message}`);
            }

            // Handle database error (old format)
            if (response.code && response.code.code === '7' && response.code.key === 'ERR_DB') {
                this.error('Database error from API, will retry later');
                return;
            }

            // Check if data exists
            if (!response.data) {
                throw new Error('No data in API response');
            }

            const device = this._findDeviceInSmarthomeData(response.data, deviceId);

            if (!device) {
                throw new Error('Device not found in response');
            }

            this.log('Device data for target temperature:', logSafe.deviceSummary(device));

            let currentMode = canonicalGvModeString(device.gv_mode);
            let hangMode = null;
            if (currentMode === GV_BOOST && this._boostHangDisplayMode) {
                // Hængende boost (A2d): Homey viser tilstanden fra før boostet, så temperaturen hører til den
                hangMode = SEMANTIC_TO_GV[this._boostHangDisplayMode];
                this.log('Måltemperatur under hængende boost: stopper boost og bruger', this._boostHangDisplayMode);
                await this._stopBoostIfActive(api, deviceId, device);
                currentMode = hangMode;
            }

            let param;
            let gvMode = currentMode;
            let nvMode = !hangMode && device.nv_mode != null && device.nv_mode !== ''
                ? String(device.nv_mode)
                : currentMode;
            let programPeriod = null;
            if (isGvProgram(currentMode)) {
                /**
                 * Program (A2c trin e): ret den aktive periodes temperatur og bliv i program med periodens tal.
                 * Webappen kan ikke dette (skyderen er skjult i program) — kombinationen er ikke bekræftet endnu.
                 */
                programPeriod = await this._activeProgramPeriod(api, device);
                param = PERIOD_TO_CONSIGNE[programPeriod];
                gvMode = PERIOD_TO_GV[programPeriod];
                nvMode = gvMode;
            } else if (isGvOff(currentMode)) {
                param = 'consigne_confort';
            } else {
                param = GV_TO_CONSIGNE[currentMode];
            }
            if (!param) {
                throw new Error(`Cannot set temperature for mode: ${currentMode}`);
            }

            const deviceTemp = this.celsiusToDeciCelsius(value);
            if (deviceTemp == null) {
                throw new Error('Kunne ikke konvertere temperatur til LVI-format');
            }
            this.log('Temperatur °C → API-heltal:', value, '→', param, deviceTemp);

            const extraFields = programPeriod ? { consigne_manuel: deviceTemp } : {};
            // A10: før skrivningen, så en poll imens ikke viser den gamle værdi; glemmes ved fejl
            this._pendingTarget = pendingTarget.startHold(value, Date.now());
            try {
                await api.setSmarthomeConsigne(deviceId, param, deviceTemp, gvMode, nvMode, extraFields);
            } catch (error) {
                this._pendingTarget = null;
                throw error;
            }

            // Opdater state uden at blokere — lang smarthome/read + retries kan ellers overskride Homey-app timeout
            this.updateDeviceState().catch((err) => {
                this.error('Opdatering efter måltemperatur fejlede:', err);
            });
        } catch (error) {
            this.error('Failed to set target temperature:', error);
            throw error;
        }
    }

    async onCapabilityHeatingMode(value) {
        try {
            const api = this.homey.app.getApi();
            const deviceId = this.getStoreValue('deviceId');

            this.log('Setting heating mode picker value to:', value, typeof value);

            await this._ensureSession();

            const pickerId = normalizeHeatingModePickerValue(value);
            const apiMode = pickerId != null ? SEMANTIC_TO_GV[pickerId] : undefined;
            if (!apiMode) {
                throw new Error(`Ukendt heating_mode-værdi: ${JSON.stringify(value)} (normaliseret: ${pickerId})`);
            }

            // Frisk række: boost-temperatur, program-temperaturer og om enheden står i boost nu
            const device = await this._readDeviceRow(api, deviceId);

            // Før kommandoen: en poll, der kører imens, må ikke vise den gamle tilstand
            this._setPendingMode(pickerId);
            if (pickerId === 'boost') {
                // Som webappens "Start boost mode": varighed + boost-temperatur, så timeren starter
                // (tilstanden før boostet gemmes løbende af pollingen, lib/boost-hang.js)
                const seconds = this._boostSecondsForStart();
                this.log('heating_mode boost -> setBoost sekunder:', seconds);
                await api.setBoost(deviceId, seconds, device.consigne_boost);
                await this._markBoostFromHomey();
            } else {
                await this._stopBoostIfActive(api, deviceId, device);
                if (pickerId === 'program') {
                    const period = await this._activeProgramPeriod(api, device, { refresh: true });
                    this.log('heating_mode program -> periode', period, 'gv_mode', PERIOD_TO_GV[period]);
                    await api.setProgram(deviceId, period, device);
                } else {
                    this.log('heating_mode', pickerId, '-> API gv_mode:', apiMode);
                    await api.setMode(deviceId, apiMode);
                }
            }

            if (this.hasCapability('heating_mode')) {
                await this.setCapabilityValue('heating_mode', pickerId);
            }
            if (this.hasCapability('onoff')) {
                await this.setCapabilityValue('onoff', !isGvOff(apiMode));
            }

            this.updateDeviceState().catch((err) => {
                this.error('Opdatering efter tilstandsskift fejlede:', err);
            });
        } catch (error) {
            this._clearPendingMode();
            this.error('Failed to set mode:', error);
            throw error;
        }
    }

    /** Boost-varighed ved start fra tilstandsvælgeren: skyderne, ellers LVI's sidst læste time_boost, ellers 1 time. */
    _boostSecondsForStart() {
        const d = this.hasCapability('boost_days') ? this.getCapabilityValue('boost_days') : 0;
        const h = this.hasCapability('boost_hours') ? this.getCapabilityValue('boost_hours') : 0;
        const m = this.hasCapability('boost_minutes') ? this.getCapabilityValue('boost_minutes') : 0;
        const fromSliders = dhmToSeconds(d, h, m);
        if (fromSliders > 0) {
            return fromSliders;
        }
        if (this._lastReadTimeBoostSec > 0) {
            return Math.min(this._lastReadTimeBoostSec, BOOST_MAX_SECONDS);
        }
        return DEFAULT_BOOST_SECONDS;
    }

    onCapabilityBoostDurationPart() {
        if (this._boostPartsFromPoll) {
            return Promise.resolve();
        }
        if (this._boostApplyTimer != null) {
            clearTimeout(this._boostApplyTimer);
        }
        this._boostApplyTimer = setTimeout(() => {
            this._boostApplyTimer = null;
            this._applyBoostFromUi().catch((err) => {
                this.error('Boost d/h/min → API fejlede:', err);
            });
        }, 450);
        return Promise.resolve();
    }

    async _applyBoostFromUi() {
        const d = this.hasCapability('boost_days') ? this.getCapabilityValue('boost_days') : 0;
        const h = this.hasCapability('boost_hours') ? this.getCapabilityValue('boost_hours') : 0;
        const m = this.hasCapability('boost_minutes') ? this.getCapabilityValue('boost_minutes') : 0;
        const boostSeconds = dhmToSeconds(d, h, m);
        this.log('Boost fra UI (d,h,min) → sekunder:', d, h, m, '→', boostSeconds);

        await this.setBoostSeconds(boostSeconds);
    }

    /** Start/ændr boost (bruges af boost-skyderne og Flow-handlingen "Start boost") */
    async setBoostSeconds(boostSeconds) {
        const api = this.homey.app.getApi();
        const deviceId = this.getStoreValue('deviceId');

        await this._ensureSession();
        const device = await this._readDeviceRow(api, deviceId);

        if (boostSeconds > 0 && boostSeconds < BOOST_MIN_SECONDS) {
            throw new Error(`Boost skal vare mindst ${BOOST_MIN_SECONDS / 60} minutter`);
        }
        if (boostSeconds > 0) {
            this._setPendingMode('boost');
        }
        try {
            if (boostSeconds > 0) {
                await api.setBoost(deviceId, boostSeconds, device.consigne_boost);
                await this._markBoostFromHomey();
            } else {
                // Alle skydere på 0 = stop boost (som webappens killBoostTimer)
                await this._stopBoostIfActive(api, deviceId, device);
            }
        } catch (error) {
            this._clearPendingMode();
            throw error;
        }

        const totalMin = Math.round(boostSeconds / 60);
        this.updateInsight('boost_time', totalMin);

        if (boostSeconds > 0 && this.hasCapability('heating_mode')) {
            // Vis boost med det samme, så fx "Stop boost" virker før næste poll (ventetilstand er sat ovenfor)
            await this.setCapabilityValue('heating_mode', 'boost');
        }

        this.updateDeviceState().catch((err) => {
            this.error('Opdatering efter boost fejlede:', err);
        });
    }

    /** Sæt tilstand (bruges af Flow-handlingerne "Sæt tilstand" og "Stop boost") */
    async setHeatingMode(mode) {
        await this.onCapabilityHeatingMode(mode);
    }

    /**
     * Flow-triggere fra pollingen: sammenlign med forrige poll og udløs kun ved reelle ændringer.
     * Første poll efter app-start udløser intet (kun udgangspunkt).
     */
    async _handleFlowState(next) {
        const prev = this._flowState || null;
        this._flowState = next;
        try {
            const events = flowCards.detectFlowEvents(prev, next, this.homey.i18n.getLanguage());
            for (const ev of events) {
                this.log('Flow-trigger:', ev.card, ev.state || '');
                await this.homey.flow.getDeviceTriggerCard(ev.card).trigger(this, ev.tokens || {}, ev.state || {});
            }
        } catch (err) {
            this.error('Flow-trigger fejlede:', err);
        }
    }
    
    async onCapabilityOnoff(value) {
        try {
            const api = this.homey.app.getApi();
            const deviceId = this.getStoreValue('deviceId');
            
            this.log('Setting on/off state to:', value);

            await this._ensureSession();

            const device = await this._readDeviceRow(api, deviceId);

            // Sluk = helt af (1), tænd = komfort (0)
            const newMode = value ? GV_COMFORT : GV_OFF;

            this.log('onoff -> API gv_mode:', newMode);
            this._setPendingMode(value ? 'comfort' : 'off');
            await this._stopBoostIfActive(api, deviceId, device);
            await api.setMode(deviceId, newMode);

            if (this.hasCapability('onoff')) {
                await this.setCapabilityValue('onoff', value);
            }
            if (value && this.hasCapability('heating_mode')) {
                await this.setCapabilityValue('heating_mode', 'comfort');
            }

            // Straks-UI: ved sluk — ingen setpoint-værdi (null), ikke kopi af rumtemp
            if (!value && this.hasCapability('target_temperature')) {
                try {
                    await this.setCapabilityValue('target_temperature', null);
                } catch (e) {
                    if (this.hasCapability('measure_temperature')) {
                        const mt = this.getCapabilityValue('measure_temperature');
                        if (typeof mt === 'number' && !Number.isNaN(mt)) {
                            await this.setCapabilityValue('target_temperature', roundTargetTempForHomeyUi(mt));
                        }
                    }
                }
                if (this.hasCapability('heating_mode')) {
                    await this.setCapabilityValue('heating_mode', 'off');
                }
                if (this.hasCapability('heating_state')) {
                    await this.setCapabilityValue('heating_state', false);
                }
            }

            this.updateDeviceState().catch((err) => {
                this.error('Opdatering efter on/off fejlede:', err);
            });
        } catch (error) {
            this._clearPendingMode();
            this.error('Failed to set on/off state:', error);
            this.updateDeviceState().catch((e) => {
                this.error('Resync efter onoff-fejl fejlede:', e);
            });
            throw error;
        }
    }
    
    /** SDK v3: insights.createLog + InsightsLog.createEntry (ikke createInsight) */
    _insightLogIds() {
        const raw = String(this.getData().id).replace(/[^a-z0-9]/gi, '').toLowerCase();
        return {
            measure_temperature: `mt${raw}`,
            target_temperature: `tt${raw}`,
            boost_time: `bt${raw}`,
        };
    }

    async initializeInsights() {
        try {
            const name = this.getName();
            const ids = this._insightLogIds();
            const defs = [
                { id: ids.measure_temperature, title: `${name} · Temperatur`, units: '°C', decimals: 1 },
                { id: ids.target_temperature, title: `${name} · Måltemperatur`, units: '°C', decimals: 1 },
                { id: ids.boost_time, title: `${name} · Boost`, units: 'min', decimals: 0 },
            ];
            for (const def of defs) {
                try {
                    await this.homey.insights.getLog(def.id);
                } catch (e) {
                    await this.homey.insights.createLog(def.id, {
                        title: def.title,
                        type: 'number',
                        units: def.units,
                        decimals: def.decimals,
                    });
                }
            }
            this.log('Insights logs oprettet (SDK v3 createLog)');
        } catch (error) {
            this.error('Failed to initialize insights:', error);
        }
    }

    async updateInsight(capability, value) {
        try {
            const ids = this._insightLogIds();
            const logId = ids[capability];
            if (!logId || value === undefined || value === null) {
                return;
            }
            const log = await this.homey.insights.getLog(logId);
            const num = typeof value === 'number' ? value : parseFloat(value);
            if (Number.isNaN(num)) {
                return;
            }
            await log.createEntry(num);
        } catch (error) {
            this.error(`Failed to update insight for ${capability}:`, error);
        }
    }
}

module.exports = YaliDigitalDevice; 