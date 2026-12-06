'use strict';

/**
 * Flow-kort for tilstand, boost og opvarmning (A5 i PROJECT.md).
 *
 * Kortene er defineret i drivers/yali-digital/driver.flow.compose.json. Her ligger logikken,
 * uden afhængighed af Homey-modulet, så den kan testes offline (test/flow.js).
 *
 * Triggere kommer fra pollingen: detectFlowEvents() sammenligner forrige og nye status og
 * melder kun reelle ændringer (ikke ved første poll efter app-start).
 */

/** Samme maks som CleverTouch/web: 43 dage, 23 timer, 59 minutter (som i device.js). */
const BOOST_MAX_SECONDS = 43 * 86400 + 23 * 3600 + 59 * 60;

const boostHang = require('./boost-hang');

/** Tilstand efter "Stop boost", når ingen tidligere tilstand er gemt */
const DEFAULT_MODE_AFTER_BOOST = 'comfort';
/** Tilstande, "Stop boost" må vende tilbage til */
const RESTORABLE_MODES = ['comfort', 'eco', 'off', 'frost', 'program'];

/** Titler til trigger-token "tilstand" (samme tekster som heating_mode.json) */
const MODE_TITLES = {
    comfort: { en: 'Comfort', da: 'Komfort' },
    eco: { en: 'Eco', da: 'Økonomi' },
    off: { en: 'Off', da: 'Slukket' },
    frost: { en: 'Frost Protection', da: 'Frostbeskyttelse' },
    boost: { en: 'Boost', da: 'Boost' },
    program: { en: 'Program', da: 'Program' },
};

function modeTitle(mode, language) {
    const t = MODE_TITLES[mode];
    if (!t) {
        return String(mode);
    }
    return t[language] || t.en;
}

/** Timer (trin af 0,25) → sekunder til setBoost, afgrænset til LVI's maks. */
function hoursToBoostSeconds(hours) {
    const h = Number(hours);
    if (!Number.isFinite(h) || h <= 0) {
        throw new Error('Boost-varighed skal være større end 0 timer');
    }
    const quarters = Math.round(h * 4);
    return Math.min(Math.max(quarters, 1) * 900, BOOST_MAX_SECONDS);
}

/**
 * Tilstand at vende tilbage til efter boost: den gemte, ellers komfort.
 * @param stored  enhedens store-værdi under boostHang.STORE_KEY (lib/boost-hang.js)
 */
function modeToRestoreAfterBoost(stored) {
    const mode = boostHang.normalizeState(stored).modeBeforeBoost;
    return RESTORABLE_MODES.includes(mode) ? mode : DEFAULT_MODE_AFTER_BOOST;
}

/**
 * Sammenlign forrige og ny status fra pollingen.
 * @param {{ mode: string, heating: boolean, boostRemaining: number } | null} prev  null ved første poll
 * @param {{ mode: string, heating: boolean, boostRemaining: number }} next
 * @returns {Array<{ card: string, tokens?: object, state?: object }>}
 */
function detectFlowEvents(prev, next, language = 'en') {
    const events = [];
    if (!prev || !next) {
        return events;
    }
    if (prev.mode !== next.mode) {
        events.push({ card: 'heating_mode_changed', tokens: { mode: modeTitle(next.mode, language) }, state: { mode: next.mode } });
        events.push({ card: 'heating_mode_changed_to', tokens: {}, state: { mode: next.mode } });
        if (next.mode === 'boost') {
            events.push({ card: 'boost_started', tokens: { remaining_minutes: Math.max(0, Math.round(next.boostRemaining || 0)) } });
        }
        if (prev.mode === 'boost') {
            events.push({ card: 'boost_ended' });
        }
    }
    if (prev.heating !== next.heating) {
        events.push({ card: next.heating ? 'heating_started' : 'heating_stopped' });
    }
    return events;
}

/** Handling "Start boost i X timer" */
async function startBoost(device, hours) {
    const seconds = hoursToBoostSeconds(hours);
    await device.setBoostSeconds(seconds);
    return seconds;
}

/**
 * Handling "Stop boost": tilbage til tilstanden fra før boostet, ellers komfort. Tilstanden gemmes
 * løbende af pollingen i store (lib/boost-hang.js, A2d), så den overlever genstart og også gælder
 * et boost startet i CleverTouch-appen. Gør intet, hvis radiatoren ikke er i boost.
 * @returns {Promise<string|null>} den tilstand, der blev sat, eller null
 */
async function stopBoost(device) {
    if (device.getCapabilityValue('heating_mode') !== 'boost') {
        return null;
    }
    const mode = modeToRestoreAfterBoost(device.getStoreValue(boostHang.STORE_KEY));
    await device.setHeatingMode(mode);
    return mode;
}

/**
 * Registrér run listeners for betingelser, handlinger og "ændrede sig til"-triggeren.
 * Kaldes én gang fra driver.onInit.
 * @param flow  this.homey.flow
 */
function registerFlowCards(flow) {
    flow.getDeviceTriggerCard('heating_mode_changed_to')
        .registerRunListener(async (args, state) => args.mode === state.mode);

    flow.getConditionCard('heating_mode_is')
        .registerRunListener(async (args) => args.device.getCapabilityValue('heating_mode') === args.mode);
    flow.getConditionCard('boost_is_active')
        .registerRunListener(async (args) => args.device.getCapabilityValue('heating_mode') === 'boost');
    flow.getConditionCard('is_heating')
        .registerRunListener(async (args) => args.device.getCapabilityValue('heating_state') === true);

    flow.getActionCard('set_heating_mode')
        .registerRunListener(async (args) => {
            if (!RESTORABLE_MODES.includes(args.mode)) {
                throw new Error(`Ukendt tilstand: ${args.mode}`);
            }
            await args.device.setHeatingMode(args.mode);
        });
    flow.getActionCard('start_boost')
        .registerRunListener(async (args) => {
            await startBoost(args.device, args.hours);
        });
    flow.getActionCard('stop_boost')
        .registerRunListener(async (args) => {
            await stopBoost(args.device);
        });
}

module.exports = {
    BOOST_MAX_SECONDS,
    DEFAULT_MODE_AFTER_BOOST,
    RESTORABLE_MODES,
    modeTitle,
    hoursToBoostSeconds,
    modeToRestoreAfterBoost,
    detectFlowEvents,
    startBoost,
    stopBoost,
    registerFlowCards,
};
