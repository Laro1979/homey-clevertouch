'use strict';

const Homey = require('homey');
const E3Api = require('./lib/e3api');
const SessionManager = require('./lib/session-manager');
const { SharedPoller } = require('./lib/shared-poller');

class LviE3App extends Homey.App {
  
  async onInit() {
    this.log('LVI E3 app is initializing...');
    try {
      const manifest = this.homey.manifest;
      this.log('App manifest id:', manifest && manifest.id, 'version:', manifest && manifest.version);
    } catch (e) {
      this.log('Could not read manifest for debug');
    }

    // Initialize the API
    this.api = new E3Api({
      log: this.log,
      error: this.error
    });

    // Login og token gemmes ét sted for hele kontoen (app-indstillinger)
    this.session = new SessionManager({
      api: this.api,
      settings: this.homey.settings,
      log: this.log,
      error: this.error
    });
    this.session.restore();

    // Én fælles læsning af LVI for alle radiatorer (A5b): 2 min, 1 min i 3 min efter en ændring
    this.poller = new SharedPoller({
      fetch: () => this._readSmarthome(),
      setTimeout: (fn, ms) => this.homey.setTimeout(fn, ms),
      clearTimeout: (handle) => this.homey.clearTimeout(handle),
      log: this.log,
      error: this.error
    });

    this.log('LVI E3 app has been initialized — brug `homey app run --remote` for live log under pairing.');
  }

  /** Gyldig session for kontoen; fallbackAccount er login fra enhedens store (migrering) */
  async ensureSession(fallbackAccount) {
    return this.session.ensureSession(fallbackAccount);
  }

  /**
   * Én smarthome/read for hele boligen (alle radiatorer er med i svaret, også med id_device).
   * Bruges af den fælles læsning; hver radiator finder sin egen række i svaret.
   */
  async _readSmarthome() {
    const api = await this.session.ensureSession();
    await api.ensureSmarthomeId();
    if (!api.smarthomeId) {
      throw new Error('smarthome_id kunne ikke bestemmes (tjek login / LVI API)');
    }
    return api.makeRequest('/smarthome/read/', {
      context: '1',
      smarthome_id: String(api.smarthomeId),
      lang: 'da_DA',
      peremption: '15000'
    });
  }

  /** Login fra parringen; gemmer kontoen, når login lykkes */
  async loginWithCredentials(email, password) {
    return this.session.loginWithCredentials(email, password);
  }

  async login(email, password, deviceId) {
    try {
      // Configure API with credentials
      this.api.email = email;
      this.api.password = password;

      // Perform login
      await this.api.login();
      await this.api.ensureSmarthomeId();

      if (deviceId) {
        this.api.setDeviceToken(deviceId, this.api.token, this.api.smarthomeId);
      }

      return { token: this.api.token, smarthomeId: this.api.smarthomeId };
    } catch (error) {
      this.error('Login failed:', error);
      throw error;
    }
  }

  getApi() {
    return this.api;
  }
}

module.exports = LviE3App;
