'use strict';

/**
 * Hængende boost i LVI's sky (A2d, 2026-12-06).
 *
 * E3-boksen slutter selv et boost og vender tilbage til tilstanden fra før boostet. Skyen følger
 * ikke altid med: read bliver ved med at vise gv_mode=4 og time_boost=60. Det skete, når boksen
 * endte i samme tilstand, som skyen viste før boostet (hypotese, tre observationer). Wakeup
 * hjælper ikke; en ny skrivning retter skyen.
 *
 * Modulet er rent (ingen LVI-kald, ingen Homey-API), så det kan testes offline (test/boost-hang.js).
 * device.js gemmer tilstanden i enhedens store under STORE_KEY og udfører handlingen.
 */

const STORE_KEY = 'boostHang';

/** time_boost (s) på eller under denne grænse tæller som "slut" */
const HANG_TIME_BOOST_MAX = 60;
/** Så længe skal read have vist boost med time_boost ≤ 60, før det regnes som hængende (besluttet 2026-12-06) */
const HANG_AFTER_MS = 3 * 60 * 1000;
/** Højst så mange forsøg på at rette skyen efter et boost fra Homey */
const MAX_RESTORE_ATTEMPTS = 3;
/**
 * En stigende time_boost inden for så lang tid efter Homeys setBoost hører til Homeys boost.
 * Senere betyder den, at boostet er forlænget eller startet igen uden for Homey.
 */
const HOMEY_BOOST_GRACE_MS = 150000;

/** Tilstande, Homey kan vise og sende i stedet for et hængende boost */
const RESTORABLE_MODES = ['comfort', 'eco', 'frost', 'off', 'program'];

const ACTION_NONE = 'none';
/** Vis den gemte tilstand i Homey; send intet (boost startet uden for Homey) */
const ACTION_DISPLAY = 'display';
/** Send den gemte tilstand til LVI og vis den (boost startet fra Homey) */
const ACTION_RESTORE = 'restore';

function emptyState() {
    return {
        modeBeforeBoost: null,
        savedAt: 0,
        fromHomey: null,
        lowSince: null,
        lastTimeBoost: null,
        restoreAttempts: 0,
    };
}

/** Gemt værdi fra store → gyldig tilstand (tåler null, gamle eller ødelagte værdier) */
function normalizeState(stored) {
    const s = emptyState();
    if (!stored || typeof stored !== 'object') {
        return s;
    }
    if (RESTORABLE_MODES.includes(stored.modeBeforeBoost)) {
        s.modeBeforeBoost = stored.modeBeforeBoost;
        s.savedAt = Number(stored.savedAt) || 0;
    }
    if (stored.fromHomey && typeof stored.fromHomey === 'object' && Number(stored.fromHomey.startedAt) > 0) {
        s.fromHomey = { startedAt: Number(stored.fromHomey.startedAt) };
    }
    if (Number.isFinite(Number(stored.lowSince)) && stored.lowSince !== null) {
        s.lowSince = Number(stored.lowSince);
    }
    if (Number.isFinite(Number(stored.lastTimeBoost)) && stored.lastTimeBoost !== null) {
        s.lastTimeBoost = Number(stored.lastTimeBoost);
    }
    s.restoreAttempts = Math.max(0, Math.floor(Number(stored.restoreAttempts) || 0));
    return s;
}

/** Homeys setBoost lykkedes: et senere hængende boost må rettes af Homey */
function markBoostFromHomey(stored, now) {
    const s = normalizeState(stored);
    s.fromHomey = { startedAt: now };
    s.lowSince = null;
    s.lastTimeBoost = null;
    s.restoreAttempts = 0;
    return s;
}

/** Homey forsøger at rette skyen: tæl forsøget */
function countRestoreAttempt(stored) {
    const s = normalizeState(stored);
    s.restoreAttempts += 1;
    return s;
}

/**
 * Én poll.
 * @param {object} stored - tidligere tilstand (fra store)
 * @param {object} read
 * @param {boolean} read.isBoost - read viser boost (gv_mode=4, og enheden er ikke slukket)
 * @param {number} read.timeBoost - time_boost fra read i sekunder (NaN hvis ukendt)
 * @param {string} read.pickerId - Homeys heating_mode-id for read (bruges, når der ikke er boost)
 * @param {boolean} read.waiting - Homey venter stadig på, at read viser brugerens valg (forældet read)
 * @param {number} now - ms
 * @returns {{ state: object, action: string, mode: string|null, reason: string }}
 */
function evaluatePoll(stored, read, now) {
    const s = normalizeState(stored);

    if (read.waiting) {
        // Forældet read: hverken gem tilstand, nulstil eller handl
        return { state: s, action: ACTION_NONE, mode: null, reason: 'venter på brugerens valg' };
    }

    if (!read.isBoost) {
        // savedAt ændres kun ved ny tilstand, så store ikke skrives ved hver poll
        if (RESTORABLE_MODES.includes(read.pickerId) && s.modeBeforeBoost !== read.pickerId) {
            s.modeBeforeBoost = read.pickerId;
            s.savedAt = now;
        }
        s.fromHomey = null;
        s.lowSince = null;
        s.lastTimeBoost = null;
        s.restoreAttempts = 0;
        return { state: s, action: ACTION_NONE, mode: null, reason: 'ikke boost' };
    }

    const t = Number(read.timeBoost);
    const known = Number.isFinite(t);

    if (known && s.lastTimeBoost != null && t > s.lastTimeBoost) {
        // Boostet er forlænget eller startet igen: begynd forfra
        s.lowSince = null;
        s.restoreAttempts = 0;
        if (s.fromHomey && now - s.fromHomey.startedAt > HOMEY_BOOST_GRACE_MS) {
            s.fromHomey = null;
        }
    }
    if (known) {
        s.lastTimeBoost = t;
    }

    if (known && t <= HANG_TIME_BOOST_MAX) {
        if (s.lowSince == null) {
            s.lowSince = now;
        }
    } else {
        s.lowSince = null;
    }

    if (s.lowSince == null || now - s.lowSince < HANG_AFTER_MS) {
        return { state: s, action: ACTION_NONE, mode: null, reason: 'boost kører' };
    }
    if (!s.modeBeforeBoost) {
        return { state: s, action: ACTION_NONE, mode: null, reason: 'hængende boost, men ingen gemt tilstand' };
    }
    if (s.fromHomey && s.restoreAttempts < MAX_RESTORE_ATTEMPTS) {
        return { state: s, action: ACTION_RESTORE, mode: s.modeBeforeBoost, reason: 'hængende boost fra Homey' };
    }
    return {
        state: s,
        action: ACTION_DISPLAY,
        mode: s.modeBeforeBoost,
        reason: s.fromHomey ? 'hængende boost fra Homey, forsøg brugt op' : 'hængende boost uden for Homey',
    };
}

module.exports = {
    STORE_KEY,
    HANG_TIME_BOOST_MAX,
    HANG_AFTER_MS,
    MAX_RESTORE_ATTEMPTS,
    HOMEY_BOOST_GRACE_MS,
    RESTORABLE_MODES,
    ACTION_NONE,
    ACTION_DISPLAY,
    ACTION_RESTORE,
    emptyState,
    normalizeState,
    markBoostFromHomey,
    countRestoreAttempt,
    evaluatePoll,
};
