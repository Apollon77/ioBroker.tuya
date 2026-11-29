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

        // own suite: the device must exist before the adapter starts, and the tests of a suite share the adapter
        suite('Test device manager', getHarness => {
            it('device manager should list a device and control it', () => {
                const harness = getHarness();
                const sendTo = (command, message) =>
                    new Promise(resolve => harness.sendTo('tuya.0', command, message, resp => resolve(resp)));
                const deviceId = 'testdevice0001';

                return (async () => {
                    // a device without IP waits for its UDP broadcast, so nothing is sent into the network
                    await harness.objects.setObjectAsync(`tuya.0.${deviceId}`, {
                        type: 'device',
                        common: { name: 'Test plug' },
                        native: {
                            devId: deviceId,
                            name: 'Test plug',
                            productKey: 'testProductKey',
                            localKey: '0123456789abcdef',
                            version: '3.3',
                            schema: [
                                { id: 1, code: 'switch_1', mode: 'rw', type: 'obj', property: { type: 'bool' } },
                                {
                                    id: 19,
                                    code: 'cur_power',
                                    mode: 'ro',
                                    type: 'obj',
                                    property: { type: 'value', unit: 'W', min: 0, max: 99999, scale: 1 },
                                },
                                {
                                    id: 18,
                                    code: 'cur_current',
                                    mode: 'ro',
                                    type: 'obj',
                                    property: { type: 'value', unit: 'mA', min: 0, max: 30000, scale: 0 },
                                },
                                { id: 17, code: 'alarm_set_1', mode: 'rw', type: 'raw', property: { type: 'raw' } },
                            ],
                        },
                    });
                    await harness.startAdapterAndWait();
                    // the states are created during the initialization
                    for (let i = 0; i < 50 && !(await harness.objects.getObjectAsync(`tuya.0.${deviceId}.1`)); i++) {
                        await new Promise(resolve => setTimeout(resolve, 200));
                    }

                    const instance = await sendTo('dm:instanceInfo', null);
                    assert.strictEqual(instance.apiVersion, 'v3');
                    assert.ok(instance.actions.some(action => action.id === 'cloudSync'));

                    const list = await sendTo('dm:loadDevices', null);
                    assert.strictEqual(list.total, 1);
                    const card = list.add.find(device => device.id === deviceId);
                    assert.ok(card, JSON.stringify(list));
                    assert.strictEqual(card.name, 'Test plug');
                    assert.deepStrictEqual(
                        card.controls.map(control => [control.id, control.type, control.stateId]),
                        [['dp_1', 'switch', `tuya.0.${deviceId}.1`]],
                    );
                    const power = card.indicators.find(indicator => indicator.id === 'power');
                    assert.deepStrictEqual(power.value, { stateId: `tuya.0.${deviceId}.19` });
                    assert.strictEqual(power.unit, 'W');
                    // all texts are translated
                    for (const indicator of card.indicators) {
                        assert.strictEqual(
                            Object.keys(indicator.tooltip).length,
                            11,
                            JSON.stringify(indicator.tooltip),
                        );
                    }
                    assert.deepStrictEqual(
                        card.actions.map(action => action.id),
                        ['poll', 'reconnect', 'settings', 'delete'],
                    );

                    const details = await sendTo('dm:deviceDetails', deviceId);
                    assert.strictEqual(details.schema.type, 'panel');
                    assert.strictEqual(details.schema.items.dp_1.oid, `tuya.0.${deviceId}.1`);
                    assert.strictEqual(details.schema.items.dp_1.control, 'switch');
                    assert.strictEqual(details.schema.items.version.data, '3.3');
                    // base64 data is not edited in the details
                    assert.strictEqual(details.schema.items.dp_17.control, undefined);

                    // the control writes the state not acknowledged, the adapter sends it to the device
                    await sendTo('dm:deviceControl', { deviceId, controlId: 'dp_1', state: true });
                    const state = await harness.states.getStateAsync(`tuya.0.${deviceId}.1`);
                    assert.strictEqual(state.val, true);
                    assert.strictEqual(state.ack, false);
                })();
            }).timeout(60000);
        });
    },
});
