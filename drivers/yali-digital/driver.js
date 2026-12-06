"use strict";

const Homey = require('homey');
const { registerFlowCards } = require('../../lib/flow-cards');

class YaliDigitalDriver extends Homey.Driver {

    async onInit() {
        // Flow-kort for tilstand, boost og opvarmning (driver.flow.compose.json)
        registerFlowCards(this.homey.flow);
        this.log("YaliDigital driver has been initialized");
    }

    async onPair(session) {
        this.log('[PAIR] onPair() started for driver yali-digital — hvis du IKKE ser denne linje når du trykker "Opret forbindelse", fejler indlæsning af pairing-skabelon (før driver-kode kører).');
        let email = '';
        let password = '';

        const onLogin = async (data) => {
            this.log('[PAIR] login handler:', { keys: data && Object.keys(data) });

            try {
                email = String((data && (data.username || data.email)) || '').trim();
                password = String((data && data.password) || '');

                // Gemmer kontoen i app-indstillinger, når login lykkes
                await this.homey.app.loginWithCredentials(email, password);

                return true;
            } catch (error) {
                this.error('Login failed:', error);
                throw new Error(this.homey.__('pair.login_failed'));
            }
        };

        session.setHandler('login', onLogin);
        session.setHandler('login_credentials', onLogin);

        session.setHandler('list_devices', async () => {
            this.log('[PAIR] list_devices handler called');

            try {
                const apiInstance = this.homey.app.getApi();
                if (!apiInstance) {
                    throw new Error(this.homey.__('pair.login_required'));
                }

                const effEmail = String((email || apiInstance.email || '')).trim();
                const effPassword = password || apiInstance.password || '';
                if (effEmail) {
                    apiInstance.email = effEmail;
                }
                if (effPassword) {
                    apiInstance.password = effPassword;
                }

                if (!apiInstance.token) {
                    if (!effEmail || !effPassword) {
                        throw new Error(this.homey.__('pair.login_required'));
                    }
                    await this.homey.app.loginWithCredentials(effEmail, effPassword);
                }

                const devices = await apiInstance.getDevices();
                
                // Map devices to Homey format
                return devices.map(device => {
                    return {
                        name: device.zone_label || device.nom_appareil,
                        data: {
                            id: device.id_device
                        },
                        store: {
                            deviceId: device.id_device,
                            email: effEmail,
                            password: effPassword
                        }
                    };
                });
            } catch (error) {
                this.error('[PAIR] list_devices failed:', error && error.message, error && error.stack);
                throw new Error(this.homey.__('pair.failed_list_devices'));
            }
        });

        this.log('[PAIR] Handlers registreret: login, login_credentials, list_devices');
    }
}

module.exports = YaliDigitalDriver;
