'use strict';

const assert = require('node:assert');
const path = require('node:path');
const { tests } = require('@iobroker/testing');

// Start a real js-controller and this adapter - See https://github.com/ioBroker/testing for details
tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('Test sendTo()', getHarness => {
            it('getDeviceInfo should answer in the format of the old admin dialog', () => {
                return new Promise((resolve, reject) => {
                    // Create a fresh harness instance each test!
                    const harness = getHarness();
                    harness.startAdapterAndWait().then(() => {
                        harness.sendTo('tuya.0', 'getDeviceInfo', null, resp => {
                            try {
                                assert.strictEqual(resp.error, null);
                                assert.deepStrictEqual(resp.result, {
                                    devices: 0,
                                    devicesConnected: 0,
                                    devicesWithLocalKey: 0,
                                    devicesWithSchema: 0,
                                });
                                resolve();
                            } catch (e) {
                                reject(e);
                            }
                        });
                    });
                });
            });

            it('adminGetDeviceInfo should answer with the translated status text', () => {
                return new Promise((resolve, reject) => {
                    const harness = getHarness();
                    harness.startAdapterAndWait().then(() => {
                        harness.sendTo('tuya.0', 'adminGetDeviceInfo', { lang: 'en' }, resp => {
                            try {
                                assert.strictEqual(typeof resp.text, 'string');
                                assert.ok(resp.text.startsWith('Status: 0 devices found in network'));
                                resolve();
                            } catch (e) {
                                reject(e);
                            }
                        });
                    });
                });
            });
        });
    },
});
