'use strict';

/**
 * Hold en ny måltemperatur fast i Homey (A10, 2026-12-06).
 *
 * LVI's smarthome/read er forsinket efter en skrivning (ca. 30 s eller mere), selvom E3-boksen har
 * den nye værdi efter ca. 10 s. Uden dette satte den forældede read skyderen tilbage til den gamle
 * værdi, og man trykkede +0,5 igen. Som ved tilstande (_setPendingMode i device.js) holdes den nye
 * værdi, indtil read viser den, dog højst HOLD_MS.
 *
 * Rent modul uden LVI-kald, testes offline (test/pending-target.js).
 */

/** Samme ventetid som tilstande (PENDING_MODE_MS i device.js): lidt over 2 poll-runder */
const HOLD_MS = 150000;

/** Samme afrunding som Homey viser (0,5 °C-trin) */
function roundHalf(c) {
    return Math.round(Number(c) * 2) / 2;
}

/** Ny måltemperatur fra Homey: hold den fast fra nu */
function startHold(celsius, now) {
    return { celsius: roundHalf(celsius), until: now + HOLD_MS };
}

/**
 * Én poll.
 * @param {{celsius:number, until:number}|null} pending
 * @param {number|null} readCelsius - måltemperaturen fra read (null/NaN = ingen, fx slukket)
 * @param {number} now
 * @returns {{ show: boolean, pending: object|null, event: 'none'|'confirmed'|'waiting'|'expired' }}
 *   show = om Homey skal vise read's værdi
 */
function evaluate(pending, readCelsius, now) {
    if (!pending) {
        return { show: true, pending: null, event: 'none' };
    }
    const read = readCelsius == null || Number.isNaN(Number(readCelsius)) ? null : roundHalf(readCelsius);
    if (read !== null && read === pending.celsius) {
        return { show: true, pending: null, event: 'confirmed' };
    }
    if (now >= pending.until) {
        return { show: true, pending: null, event: 'expired' };
    }
    return { show: false, pending, event: 'waiting' };
}

module.exports = {
    HOLD_MS,
    roundHalf,
    startHold,
    evaluate,
};
