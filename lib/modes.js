'use strict';

/**
 * LVI E3 gv_mode / nv_mode ↔ Homey heating_mode.
 *
 * Facit: hemphen/clevertouch (src/clevertouch/devices/radiator.py, _HEAT_MODE_TO_DEVICE / _DEVICE_TO_MODE_TYPE),
 * bekræftet på rigtige radiatorer 2026-10-26 (gv 2 = frost i CleverTouch).
 *
 * Skrives (gv_mode = nv_mode): 0 komfort, 1 slukket, 2 frost, 3 eco, 4 boost, 11 program.
 * Læses desuden: 8 = program i en komfort-periode, 11 = program i en eco-periode, 14 = slukket (ældre logs).
 * Program skrives som webappen: 8 i en komfort-periode, 11 i en eco-periode (16 i en booster-periode) — se lib/program.js.
 */
const GV_COMFORT = '0';
const GV_OFF = '1';
const GV_FROST = '2';
const GV_ECO = '3';
const GV_BOOST = '4';
const GV_PROGRAM_COMFORT = '8';
const GV_PROGRAM = '11';
const GV_PROGRAM_BOOST = '16';
const GV_OFF_ALT = '14';

const GV_TO_PICKER_ID = {
    [GV_OFF]: 'off',
    [GV_OFF_ALT]: 'off',
    [GV_COMFORT]: 'comfort',
    [GV_ECO]: 'eco',
    [GV_FROST]: 'frost',
    [GV_BOOST]: 'boost',
    [GV_PROGRAM_COMFORT]: 'program',
    [GV_PROGRAM]: 'program',
    [GV_PROGRAM_BOOST]: 'program',
};

/** Semantisk picker-id → LVI gv_mode (det der skrives) */
const SEMANTIC_TO_GV = {
    off: GV_OFF,
    comfort: GV_COMFORT,
    eco: GV_ECO,
    frost: GV_FROST,
    boost: GV_BOOST,
    program: GV_PROGRAM,
};

/** LVI gv_mode → consigne-felt for tilstandens måltemperatur (program afgøres af enhedens data) */
const GV_TO_CONSIGNE = {
    [GV_COMFORT]: 'consigne_confort',
    [GV_ECO]: 'consigne_eco',
    [GV_FROST]: 'consigne_hg',
    [GV_BOOST]: 'consigne_boost',
};

/**
 * Samme rækkefølge som values[] i .homeycompose/capabilities/heating_mode.json.
 * Homey picker sender ofte indeks 0..5 (tal/streng) — det er picker-indeks, ikke LVI-tal.
 */
const HEATING_MODE_PICKER_ORDER = ['comfort', 'eco', 'off', 'frost', 'boost', 'program'];

/**
 * Normalisér LVI gv_mode til nøgle for GV_TO_PICKER_ID (0,1,2,3,4,8,11,14).
 * Tom/ugyldig værdi → komfort.
 */
function canonicalGvModeString(gv) {
    if (gv === null || gv === undefined || gv === '') {
        return GV_COMFORT;
    }
    const n = parseInt(String(gv).trim(), 10);
    if (Number.isNaN(n)) {
        return GV_COMFORT;
    }
    return String(n);
}

function isGvOff(gv) {
    const g = canonicalGvModeString(gv);
    return g === GV_OFF || g === GV_OFF_ALT;
}

function isGvProgram(gv) {
    const g = canonicalGvModeString(gv);
    return g === GV_PROGRAM || g === GV_PROGRAM_COMFORT || g === GV_PROGRAM_BOOST;
}

/** LVI gv_mode → Homey heating_mode-id. Ukendte tal vises som komfort. */
function pickerIdForGv(gv) {
    return GV_TO_PICKER_ID[canonicalGvModeString(gv)] || GV_TO_PICKER_ID[GV_COMFORT];
}

/**
 * Homey: semantiske id'er (comfort, …), heltals-indeks 0..5, streng "0".."5", eller { id }.
 */
function normalizeHeatingModePickerValue(value) {
    let v = value;
    if (v != null && typeof v === 'object' && v.id != null) {
        v = v.id;
    }
    if (v === null || v === undefined) {
        return null;
    }
    if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < HEATING_MODE_PICKER_ORDER.length) {
        return HEATING_MODE_PICKER_ORDER[v];
    }
    const s = String(v).trim().toLowerCase();
    if (/^\d+$/.test(s)) {
        const idx = parseInt(s, 10);
        if (idx >= 0 && idx < HEATING_MODE_PICKER_ORDER.length) {
            return HEATING_MODE_PICKER_ORDER[idx];
        }
        return null;
    }
    const aliases = {
        heat: 'comfort',
        heating: 'comfort',
    };
    const key = aliases[s] || s;
    if (SEMANTIC_TO_GV[key] !== undefined) {
        return key;
    }
    return null;
}

module.exports = {
    GV_COMFORT,
    GV_OFF,
    GV_FROST,
    GV_ECO,
    GV_BOOST,
    GV_PROGRAM_COMFORT,
    GV_PROGRAM,
    GV_PROGRAM_BOOST,
    GV_OFF_ALT,
    GV_TO_PICKER_ID,
    SEMANTIC_TO_GV,
    GV_TO_CONSIGNE,
    HEATING_MODE_PICKER_ORDER,
    canonicalGvModeString,
    isGvOff,
    isGvProgram,
    pickerIdForGv,
    normalizeHeatingModePickerValue,
};
