'use strict';

const assert = require('node:assert');
const path = require('node:path');
const { tests } = require('@iobroker/testing');

// Start a real js-controller and this adapter - See https://github.com/ioBroker/testing for details
tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('Test sendTo()', getHarness => {
            it('getDeviceInfo and adminGetDeviceInfo should answer', () => {
                // Create a fresh harness instance each test!
                const harness = getHarness();
                const sendTo = (command, message) =>
                    new Promise(resolve => harness.sendTo('tuya.0', command, message, resp => resolve(resp)));

                return harness.startAdapterAndWait().then(async () => {
                    // answer in the format of the old HTML admin dialog
                    const info = await sendTo('getDeviceInfo', null);
                    assert.strictEqual(info.error, null);
                    assert.deepStrictEqual(info.result, {
                        devices: 0,
                        devicesConnected: 0,
                        devicesWithLocalKey: 0,
                        devicesWithSchema: 0,
                    });

                    // translated status text for the JsonConfig dialog
                    const status = await sendTo('adminGetDeviceInfo', { lang: 'en' });
                    assert.strictEqual(typeof status.text, 'string');
                    assert.ok(status.text.startsWith('Status: 0 devices found in network'), status.text);
                });
            }).timeout(60000);
        });
    },
});
