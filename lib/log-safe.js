'use strict';

/**
 * Sikker logning (A8, 2026-12-06).
 *
 * Homeys log kan følge med i diagnoserapporter til udvikleren. LVI's svar indeholder brugernes
 * e-mails (users), boligens placering (latitude/longitude), E3-boksens MAC-adresse,
 * smarthome_id og tokens. Derfor logges aldrig hele svar, kun et resumé, og parametre/objekter
 * renses for følsomme felter, før de logges.
 */

const HIDDEN = '[skjult]';

// Nøgler (små bogstaver), hvis værdi aldrig må logges
const SENSITIVE_KEYS = new Set([
    'email', 'mail', 'login', 'username', 'password', 'pass', 'passwd',
    'token', 'access_token', 'refresh_token', 'id_token', 'jwt', 'bearer', 'session', 'session_id',
    'authorization', 'cookie', 'cookies', 'set-cookie',
    'smarthome_id', 'smarthomeid', 'mac_address', 'mac', 'user_id', 'id_user',
    'latitude', 'longitude', 'lat', 'lng', 'lon', 'address', 'phone', 'firstname', 'lastname', 'name_user',
    'users',
]);

const EMAIL_RE = /[^\s@"'<>]+@[^\s@"'<>]+\.[a-z]{2,}/gi;

function isSensitiveKey(key) {
    const k = String(key).toLowerCase();
    if (SENSITIVE_KEYS.has(k)) {
        return true;
    }
    // Formularfelter som query[smarthome_id] og user[email]
    const inner = k.match(/\[([^\]]+)\]$/);
    return !!(inner && SENSITIVE_KEYS.has(inner[1]));
}

/** Kopi af værdien, hvor følsomme felter og e-mailadresser er skjult. Ændrer ikke originalen. */
function redact(value, depth = 0) {
    if (depth > 8) {
        return '[…]';
    }
    if (typeof value === 'string') {
        return value.replace(EMAIL_RE, HIDDEN);
    }
    if (Array.isArray(value)) {
        return value.map(v => redact(v, depth + 1));
    }
    if (value && typeof value === 'object') {
        const out = {};
        for (const [key, v] of Object.entries(value)) {
            out[key] = isSensitiveKey(key) && v != null && v !== '' ? HIDDEN : redact(v, depth + 1);
        }
        return out;
    }
    return value;
}

function countDevices(data) {
    if (!data || typeof data !== 'object') {
        return null;
    }
    if (Array.isArray(data.devices)) {
        return data.devices.length;
    }
    if (data.devices && typeof data.devices === 'object') {
        return Object.keys(data.devices).length;
    }
    if (Array.isArray(data.zones)) {
        return data.zones.reduce((n, z) => n + ((z && z.devices) || []).length, 0);
    }
    return null;
}

/** Kort resumé af et LVI-svar: kode, besked og antal enheder. Aldrig selve data. */
function summary(response) {
    if (response == null) {
        return String(response);
    }
    if (typeof response !== 'object') {
        return redact(String(response)).slice(0, 200);
    }
    const parts = [];
    const code = response.code;
    if (code && typeof code === 'object') {
        parts.push(`code=${code.code != null ? code.code : '?'}${code.key ? ` ${code.key}` : ''}`);
    } else if (code != null) {
        parts.push(`code=${code}`);
    }
    if (response.error) {
        parts.push(`error=${redact(String(response.message || response.error)).slice(0, 120)}`);
    }
    if (response.access_token) {
        parts.push('access_token=ja');
    }
    const n = countDevices(response.data);
    if (n != null) {
        parts.push(`enheder=${n}`);
    } else if (response.data !== undefined) {
        parts.push(`data=${Array.isArray(response.data) ? `liste(${response.data.length})` : typeof response.data}`);
    }
    return parts.length ? parts.join(' ') : `nøgler: ${Object.keys(response).slice(0, 8).join(',')}`;
}

/** Kort resumé af en radiators række (ingen id'er ud over id_device). */
function deviceSummary(device) {
    if (!device || typeof device !== 'object') {
        return String(device);
    }
    const keys = ['id_device', 'gv_mode', 'nv_mode', 'temperature_air', 'consigne_confort', 'consigne_eco',
        'consigne_hg', 'consigne_boost', 'consigne_manuel', 'time_boost', 'heating_up'];
    return keys.filter(k => device[k] !== undefined).map(k => `${k}=${device[k]}`).join(' ');
}

module.exports = {
    HIDDEN,
    redact,
    summary,
    deviceSummary,
    isSensitiveKey,
};
