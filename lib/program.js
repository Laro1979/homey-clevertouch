'use strict';

/**
 * Aktiv periode i et LVI-ugeprogram — samme regel som CleverTouch-webappen (updateTimeLineProgram).
 *
 * Skemaet kommer fra human/sandbox/convert_program/ (E3Api.getProgram): `program[0..6]` er ugedage
 * (0 = søndag, som Date.getDay()), hver med `nice` = objekt af perioder { start: 'HH:MM', end: 'HH:MM',
 * value: 'comfort' | 'eco' | 'booster' }. Bekræftet live på en radiator 2026-10-27.
 *
 * Webappen: udgangspunkt eco; ligger klokkeslættet i en comfort-/booster-periode i dag, er den aktiv.
 * Afvigelser (åbenlyst sikrere): slut er eksklusiv (07:45 hører til næste periode), og slut '00:00' betyder midnat
 * i aften — webappen ville læse den som i morges og misse en komfort-periode, der slutter ved midnat.
 */

const { GV_PROGRAM, GV_PROGRAM_COMFORT, GV_PROGRAM_BOOST } = require('./modes');

const PERIOD_COMFORT = 'comfort';
const PERIOD_ECO = 'eco';
const PERIOD_BOOSTER = 'booster';

/** Periode → gv_mode/nv_mode, som webappen sender ved skift til program */
const PERIOD_TO_GV = {
    [PERIOD_COMFORT]: GV_PROGRAM_COMFORT,
    [PERIOD_ECO]: GV_PROGRAM,
    [PERIOD_BOOSTER]: GV_PROGRAM_BOOST,
};

/** Periode → consigne-feltet med periodens temperatur */
const PERIOD_TO_CONSIGNE = {
    [PERIOD_COMFORT]: 'consigne_confort',
    [PERIOD_ECO]: 'consigne_eco',
    [PERIOD_BOOSTER]: 'consigne_boost',
};

/** gv_mode fra read → periode (reserve, når skemaet ikke kan hentes) */
function periodFromGvMode(gv) {
    const g = String(gv == null ? '' : gv).trim();
    if (g === GV_PROGRAM_COMFORT) return PERIOD_COMFORT;
    if (g === GV_PROGRAM_BOOST) return PERIOD_BOOSTER;
    if (g === GV_PROGRAM) return PERIOD_ECO;
    return null;
}

/** 'HH:MM' → minutter efter midnat, eller null */
function timeToMinutes(hhmm) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
    if (!m) return null;
    return Number(m[1]) * 60 + Number(m[2]);
}

const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Ugedag (0 = søndag) og minutter efter midnat i tidszonen `timeZone` (fx Homeys 'Europe/Copenhagen') */
function localTimeParts(date, timeZone) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone,
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
    }).formatToParts(date);
    const get = type => (parts.find(p => p.type === type) || {}).value;
    return {
        weekday: WEEKDAYS[get('weekday')],
        minutes: Number(get('hour')) * 60 + Number(get('minute')),
    };
}

/**
 * Aktiv periode lige nu: 'comfort' | 'eco' | 'booster', eller null hvis skemaet mangler dagen.
 * @param {object} program - data.program fra convert_program
 * @param {Date} date
 * @param {string} timeZone - IANA-tidszone
 */
function activeProgramPeriod(program, date, timeZone) {
    if (!program) return null;
    const { weekday, minutes } = localTimeParts(date, timeZone);
    const day = program[weekday] || program[String(weekday)];
    if (!day || !day.nice) return null;

    let period = PERIOD_ECO;
    for (const p of Object.values(day.nice)) {
        if (!p || (p.value !== PERIOD_COMFORT && p.value !== PERIOD_BOOSTER)) continue;
        const start = timeToMinutes(p.start);
        let end = timeToMinutes(p.end);
        if (start == null || end == null) continue;
        if (start === end) {
            // Som webappen: start = slut tæller som aktiv (hele døgnet)
            period = p.value;
            continue;
        }
        if (end === 0) end = 24 * 60;
        if (start <= minutes && minutes < end) {
            period = p.value;
        }
    }
    return period;
}

module.exports = {
    PERIOD_COMFORT,
    PERIOD_ECO,
    PERIOD_BOOSTER,
    PERIOD_TO_GV,
    PERIOD_TO_CONSIGNE,
    periodFromGvMode,
    timeToMinutes,
    localTimeParts,
    activeProgramPeriod,
};
