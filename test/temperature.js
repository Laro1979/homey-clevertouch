// LVI E3 human API: °C = (deviceInt - 320) / 18  (jf. clevertouch Temperature)
function lviDeviceToCelsius(value) {
    if (value === undefined || value === null || value === '') {
        return null;
    }
    const parsed = parseFloat(value);
    if (isNaN(parsed)) {
        return null;
    }
    return (parsed - 320) / 18;
}

console.log('\nLVI temperatur (API-heltal → °C):');
console.log('716 →', lviDeviceToCelsius(716), '°C (forvent ~22)');
console.log('715 →', lviDeviceToCelsius(715), '°C');
console.log('410 →', lviDeviceToCelsius(410), '°C (frost, forvent ~5)');
console.log('644 →', lviDeviceToCelsius(644), '°C (eco, forvent ~18)');
