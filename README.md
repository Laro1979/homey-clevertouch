# CleverTouch for Homey

Unofficial Homey Pro app for LVI / Purmo **Yali Digital** electric radiators, connected through the **CleverTouch E3** cloud service with your existing CleverTouch account.

For each radiator, Homey shows the room temperature, the target temperature, the mode (Comfort, Eco, Frost protection, Program, Off) and whether it is heating. You can change all of these, start or stop a timed boost, and use the Flow cards in your automations. Changes made in the CleverTouch app or on the E3 controller are picked up automatically.

This app is not affiliated with or endorsed by LVI or Purmo.

## Reporting a problem

Please use [Issues](../../issues). Include your Homey version, the app version and what you expected to happen. **Never post your CleverTouch e-mail address, password or other personal details.** The app's log does not contain them.

## Development

Requires Node.js and the Homey CLI (`npm install -g homey`).

```bash
npm install
homey app validate --level publish
homey app run --remote      # run on a Homey Pro on the same network, with live log
```

`app.json` is generated. Edit `.homeycompose/app.json`, `.homeycompose/capabilities/` and `drivers/yali-digital/driver.compose.json` instead, then run `homey app build`.

Offline tests (they do not call the CleverTouch service):

```bash
for t in test/*.js; do node "$t"; done
```

E3 temperatures are tenths of a degree Fahrenheit: `°C = (value − 320) / 18`. Mode numbers are in `lib/modes.js`.

## License

GPL-3.0, see [LICENSE](LICENSE).
