'use strict';

/**
 * Fælles læsning af LVI for alle radiatorer (A5b, 2026-12-06).
 *
 * LVI's smarthome/read returnerer altid hele boligen (alle radiatorer), også med id_device.
 * Før A5b læste hver radiator selv hvert minut (5 ens læsninger pr. minut). Nu laver én timer
 * én læsning og deler svaret ud til alle registrerede radiatorer.
 *
 * Interval: NORMAL_MS (2 min), og FAST_MS (1 min) i FAST_WINDOW_MS (3 min) efter en ændring
 * fra Homey (nudge), så en ændring når at blive bekræftet inden PENDING_MODE_MS (150 s).
 *
 * refresh() samler samtidige ønsker til én læsning. Kommer et ønske, mens en læsning er i gang,
 * laves én ny læsning bagefter, fordi den igangværende kan være startet før en skrivning.
 *
 * Rent modul: fetch og timere sprøjtes ind, så det kan testes offline (test/shared-poller.js).
 */

const NORMAL_MS = 2 * 60 * 1000;
const FAST_MS = 60 * 1000;
const FAST_WINDOW_MS = 3 * 60 * 1000;

class SharedPoller {
    /**
     * @param {object} opts
     * @param {() => Promise<object>} opts.fetch - én smarthome/read for hele boligen
     * @param {(fn: Function, ms: number) => any} opts.setTimeout
     * @param {(handle: any) => void} opts.clearTimeout
     * @param {() => number} [opts.now]
     * @param {Function} [opts.log]
     * @param {Function} [opts.error]
     */
    constructor({ fetch, setTimeout, clearTimeout, now = () => Date.now(), log = () => {}, error = () => {} }) {
        this._fetch = fetch;
        this._setTimeout = setTimeout;
        this._clearTimeout = clearTimeout;
        this._now = now;
        this._log = log;
        this._error = error;
        this._handlers = new Map();
        this._timer = null;
        this._fastUntil = 0;
        this._inFlight = null;
        this._again = null;
        this._stopped = false;
    }

    /** Radiatoren får hvert svar via onData(response). Starter timeren ved første registrering. */
    register(id, onData) {
        this._handlers.set(String(id), onData);
        this._stopped = false;
        if (this._timer == null && this._inFlight == null) {
            this._schedule();
        }
    }

    unregister(id) {
        this._handlers.delete(String(id));
        if (this._handlers.size === 0) {
            this.stop();
        }
    }

    stop() {
        this._stopped = true;
        if (this._timer != null) {
            this._clearTimeout(this._timer);
            this._timer = null;
        }
    }

    /** Ændring fra Homey: læs hvert minut de næste 3 min */
    nudge() {
        this._fastUntil = this._now() + FAST_WINDOW_MS;
        // Står timeren til et langt interval, forkortes det
        if (this._timer != null && this._inFlight == null) {
            this._clearTimeout(this._timer);
            this._timer = null;
            this._schedule();
        }
    }

    /** Næste interval ud fra, om vi er i 3-minutters-vinduet efter en ændring */
    currentInterval() {
        return this._now() < this._fastUntil ? FAST_MS : NORMAL_MS;
    }

    /**
     * Læs nu (samlet). Løses, når en læsning startet efter kaldet er delt ud.
     * @returns {Promise<void>}
     */
    refresh() {
        if (this._inFlight) {
            // Den igangværende læsning kan være fra før en skrivning: én ny bagefter
            if (!this._again) {
                this._again = this._inFlight.then(() => {
                    this._again = null;
                    return this._run();
                });
            }
            return this._again;
        }
        return this._run();
    }

    _schedule() {
        if (this._stopped || this._handlers.size === 0) {
            return;
        }
        const ms = this.currentInterval();
        this._timer = this._setTimeout(() => {
            this._timer = null;
            this.refresh().catch(() => {});
        }, ms);
    }

    _run() {
        if (this._timer != null) {
            this._clearTimeout(this._timer);
            this._timer = null;
        }
        this._inFlight = (async () => {
            let response = null;
            try {
                response = await this._fetch();
            } catch (err) {
                this._error('Fælles læsning fejlede:', err && err.message);
            }
            if (response) {
                for (const [id, onData] of this._handlers) {
                    try {
                        await onData(response);
                    } catch (err) {
                        // Én radiators fejl må ikke stoppe de andre
                        this._error(`Fælles læsning: ${id} fejlede:`, err && err.message);
                    }
                }
            }
        })();
        const done = this._inFlight;
        return done.finally(() => {
            if (this._inFlight === done) {
                this._inFlight = null;
            }
            if (this._timer == null && !this._again) {
                this._schedule();
            }
        });
    }
}

module.exports = {
    SharedPoller,
    NORMAL_MS,
    FAST_MS,
    FAST_WINDOW_MS,
};
