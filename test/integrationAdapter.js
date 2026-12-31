'use strict';

const assert = require('node:assert');
const dgram = require('node:dgram');
const path = require('node:path');
const { tests } = require('@iobroker/testing');

/**
 * true if another socket (the adapter's UDP discovery, started by `initDone()`) is bound to the UDP port.
 * The probe holds the port for a moment, so it waits first: the adapter binds only once and gives up if the port is taken.
 */
async function isUdpPortInUse(port) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    return new Promise(resolve => {
        const socket = dgram.createSocket('udp4');
        socket.once('error', () => resolve(true));
        socket.bind(port, () => socket.close(() => resolve(false)));
    });
}

async function waitFor(check, what) {
    for (let i = 0; i < 50; i++) {
        if (await check()) {
            return;
        }
        await new Promise(resolve => setTimeout(resolve, 200));
    }
    assert.fail(`Timeout waiting for ${what}`);
}

/**
 * Answers the messages of the adapter to its host in place of the host process, which the harness does not run.
 *
 * @param harness the test harness
 * @param answer returns the answer of the host to a message
 * @returns the received messages
 */
async function answerAsHost(harness, answer) {
    const hostId = `system.host.${harness.getAdapterHostName()}`;
    const messages = new Array();
    harness.on('stateChange', (id, state) => {
        if (id !== `messagebox.${hostId}` || !state?.callback) {
            return;
        }
        messages.push(state);
        harness.dbConnection.pushMessage(state.from, {
            command: state.command,
            message: answer(state),
            from: hostId,
            callback: { ...state.callback, ack: true },
        });
    });
    await harness.dbConnection.subscribeMessage(hostId);
    return messages;
}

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
                    assert.ok(status.text.startsWith('Status: 0 known devices, 0 set up for a local connection'), status.text);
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
                const breakerId = 'testbreaker001';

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
                    // an energy meter with a circuit switch: switched only after a confirmation
                    await harness.objects.setObjectAsync(`tuya.0.${breakerId}`, {
                        type: 'device',
                        common: { name: 'Test breaker' },
                        native: {
                            devId: breakerId,
                            name: 'Test breaker',
                            productKey: 'testBreakerKey',
                            localKey: 'fedcba9876543210',
                            version: '3.4',
                            schema: [
                                {
                                    id: 1,
                                    code: 'forward_energy_total',
                                    mode: 'ro',
                                    type: 'obj',
                                    property: { type: 'value', unit: 'kW·h', min: 0, max: 99999999, scale: 2 },
                                },
                                {
                                    id: 9,
                                    code: 'fault',
                                    mode: 'ro',
                                    type: 'obj',
                                    property: { type: 'bitmap', label: ['short_circuit_alarm', 'ov_cr'] },
                                },
                                { id: 12, code: 'clear_energy', mode: 'rw', type: 'obj', property: { type: 'bool' } },
                                { id: 16, code: 'switch', mode: 'rw', type: 'obj', property: { type: 'bool' } },
                            ],
                        },
                    });
                    await harness.startAdapterAndWait();
                    // the states are created during the initialization
                    for (
                        let i = 0;
                        i < 50 &&
                        !(
                            (await harness.objects.getObjectAsync(`tuya.0.${deviceId}.1`)) &&
                            (await harness.objects.getObjectAsync(`tuya.0.${breakerId}.16`))
                        );
                        i++
                    ) {
                        await new Promise(resolve => setTimeout(resolve, 200));
                    }

                    const instance = await sendTo('dm:instanceInfo', null);
                    assert.strictEqual(instance.apiVersion, 'v3');
                    assert.ok(instance.actions.some(action => action.id === 'cloudSync'));

                    const list = await sendTo('dm:loadDevices', null);
                    assert.strictEqual(list.total, 2);
                    const card = list.add.find(device => device.id === deviceId);
                    assert.ok(card, JSON.stringify(list));
                    assert.strictEqual(card.name, 'Test plug');
                    assert.deepStrictEqual(
                        card.controls.map(control => [control.id, control.type, control.stateId]),
                        [['dp_1', 'switch', `tuya.0.${deviceId}.1`]],
                    );
                    assert.strictEqual(card.controls[0].label.de, 'Schalter 1');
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
                    // translated names, numbered codes get the number, the code is the tooltip
                    assert.strictEqual(details.schema.items.dp_17.label.de, 'Alarmeinstellungen 1 (17)');
                    assert.strictEqual(details.schema.items.dp_17.tooltip, 'alarm_set_1');
                    assert.strictEqual(details.schema.items.dp_18.label.de, 'Strom (18)');

                    // the control writes the state not acknowledged, the adapter sends it to the device
                    await sendTo('dm:deviceControl', { deviceId, controlId: 'dp_1', state: true });
                    const state = await harness.states.getStateAsync(`tuya.0.${deviceId}.1`);
                    assert.strictEqual(state.val, true);
                    assert.strictEqual(state.ack, false);

                    // the circuit switch is no control, its indicator triggers an action that asks first
                    const breaker = list.add.find(device => device.id === breakerId);
                    assert.ok(breaker, JSON.stringify(list));
                    assert.deepStrictEqual(breaker.controls, []);
                    const switchIndicator = breaker.indicators.find(indicator => indicator.id === 'dp_16');
                    assert.deepStrictEqual(switchIndicator.value, { stateId: `tuya.0.${breakerId}.16` });
                    assert.strictEqual(switchIndicator.actionId, 'switch_16');
                    assert.ok(breaker.actions.some(action => action.id === 'switch_16'));

                    const breakerDetails = await sendTo('dm:deviceDetails', breakerId);
                    const items = breakerDetails.schema.items;
                    assert.strictEqual(items.dp_1.label.de, 'Energie (1)');
                    // the bits of a bitmap
                    assert.strictEqual(items['dp_9-0'].label.de, 'Fehler: Kurzschluss (9-0)');
                    assert.strictEqual(items['dp_9-1'].label.en, 'Fault: Overcurrent (9-1)');
                    assert.strictEqual(items.dp_12.control, 'button');
                    assert.ok(items.dp_12.confirm.text.de.includes('rückgängig'), JSON.stringify(items.dp_12));
                    assert.strictEqual(items.dp_16.control, 'switch');
                    assert.ok(items.dp_16.confirm.text.de.includes('Stromkreis'), JSON.stringify(items.dp_16));

                    const switchId = `tuya.0.${breakerId}.16`;
                    // cancelled: nothing is written
                    let answer = await sendTo('dm:deviceAction', { deviceId: breakerId, actionId: 'switch_16' });
                    assert.strictEqual(answer.type, 'confirm', JSON.stringify(answer));
                    assert.strictEqual(
                        answer.confirm.en,
                        'Switch on "Test breaker"? The connected circuit will then be supplied with power again.',
                    );
                    answer = await sendTo('dm:actionProgress', { origin: answer.origin, confirm: false });
                    assert.strictEqual(answer.type, 'result', JSON.stringify(answer));
                    assert.ok(!(await harness.states.getStateAsync(switchId))?.val);

                    // confirmed: switched on, not acknowledged
                    answer = await sendTo('dm:deviceAction', { deviceId: breakerId, actionId: 'switch_16' });
                    assert.strictEqual(answer.type, 'confirm', JSON.stringify(answer));
                    answer = await sendTo('dm:actionProgress', { origin: answer.origin, confirm: true });
                    assert.strictEqual(answer.type, 'result', JSON.stringify(answer));
                    const switched = await harness.states.getStateAsync(switchId);
                    assert.strictEqual(switched.val, true);
                    assert.strictEqual(switched.ack, false);
                })();
            }).timeout(60000);
        });

        suite('Test invalid local key, connection settings and gateway deletion', getHarness => {
            it('adapter should survive an invalid local key, hide the key and delete sub devices with the gateway', () => {
                const harness = getHarness();
                const sendTo = (command, message) =>
                    new Promise(resolve => harness.sendTo('tuya.0', command, message, resp => resolve(resp)));
                const badKeyId = 'testbadkey0001';
                const gatewayId = 'testgateway001';
                const subDeviceId = 'testsubdev0001';
                const schema = [{ id: 1, code: 'switch_1', mode: 'rw', type: 'obj', property: { type: 'bool' } }];

                return (async () => {
                    // with an IP the tuyapi device is created at once, and tuyapi throws for this key
                    await harness.objects.setObjectAsync(`tuya.0.${badKeyId}`, {
                        type: 'device',
                        common: { name: 'Bad key' },
                        native: {
                            devId: badKeyId,
                            name: 'Bad key',
                            ip: '127.0.0.1',
                            localKey: 'short',
                            version: '3.3',
                            schema,
                        },
                    });
                    await harness.objects.setObjectAsync(`tuya.0.${gatewayId}`, {
                        type: 'device',
                        common: { name: 'Gateway' },
                        native: {
                            devId: gatewayId,
                            name: 'Gateway',
                            localKey: '0123456789abcdef',
                            version: '3.3',
                            schema,
                        },
                    });
                    await harness.objects.setObjectAsync(`tuya.0.${subDeviceId}`, {
                        type: 'device',
                        common: { name: 'Sub device' },
                        native: { devId: subDeviceId, name: 'Sub device', meshId: gatewayId, cid: 'sub1', schema },
                    });
                    await harness.startAdapterAndWait();
                    await waitFor(
                        async () => !!(await harness.objects.getObjectAsync(`tuya.0.${subDeviceId}.1`)),
                        'the states of the sub device',
                    );
                    // the initialization of all devices finished, also of the one with the invalid key
                    await waitFor(() => isUdpPortInUse(6666), 'the UDP discovery');
                    assert.ok(harness.isAdapterRunning(), 'adapter stopped because of the invalid local key');

                    const list = await sendTo('dm:loadDevices', null);
                    for (const id of [badKeyId, gatewayId, subDeviceId]) {
                        assert.ok(
                            list.add.some(device => device.id === id),
                            id,
                        );
                    }
                    const gatewayCard = list.add.find(device => device.id === gatewayId);
                    const deleteAction = gatewayCard.actions.find(action => action.id === 'delete');
                    assert.ok(deleteAction.confirmation.en.includes('sub devices'), JSON.stringify(deleteAction));

                    // "Connect again" reports the invalid key instead of a success
                    let reconnect = await sendTo('dm:deviceAction', { deviceId: badKeyId, actionId: 'reconnect' });
                    assert.strictEqual(reconnect.type, 'message', JSON.stringify(reconnect));
                    assert.ok(reconnect.message.includes('16'), JSON.stringify(reconnect));
                    reconnect = await sendTo('dm:actionProgress', { origin: reconnect.origin });
                    assert.strictEqual(reconnect.type, 'result', JSON.stringify(reconnect));

                    // the form does not contain the local key
                    let answer = await sendTo('dm:deviceAction', { deviceId: gatewayId, actionId: 'settings' });
                    assert.strictEqual(answer.type, 'form', JSON.stringify(answer));
                    assert.strictEqual(answer.form.data.localKey, '');
                    // a key with the wrong length is refused and not stored
                    answer = await sendTo('dm:actionProgress', {
                        origin: answer.origin,
                        data: { noLocalConnection: false, ip: '', version: '3.3', localKey: 'tooshort' },
                    });
                    assert.strictEqual(answer.type, 'message', JSON.stringify(answer));
                    assert.ok(answer.message.includes('16'), JSON.stringify(answer));
                    await sendTo('dm:actionProgress', { origin: answer.origin });
                    let gateway = await harness.objects.getObjectAsync(`tuya.0.${gatewayId}`);
                    assert.strictEqual(gateway.native.localKey, '0123456789abcdef');

                    // an empty key field keeps the stored key
                    answer = await sendTo('dm:deviceAction', { deviceId: gatewayId, actionId: 'settings' });
                    assert.strictEqual(answer.type, 'form', JSON.stringify(answer));
                    answer = await sendTo('dm:actionProgress', {
                        origin: answer.origin,
                        data: { noLocalConnection: false, ip: '127.0.0.2', version: '3.3', localKey: '' },
                    });
                    assert.strictEqual(answer.type, 'message', JSON.stringify(answer));
                    assert.strictEqual(answer.message.en, 'Settings saved', JSON.stringify(answer));
                    await sendTo('dm:actionProgress', { origin: answer.origin });
                    gateway = await harness.objects.getObjectAsync(`tuya.0.${gatewayId}`);
                    assert.strictEqual(gateway.native.ip, '127.0.0.2');
                    assert.strictEqual(gateway.native.localKey, '0123456789abcdef');

                    answer = await sendTo('dm:deviceAction', { deviceId: gatewayId, actionId: 'delete' });
                    assert.strictEqual(answer.type, 'result', JSON.stringify(answer));
                    assert.strictEqual(await harness.objects.getObjectAsync(`tuya.0.${gatewayId}`), null);
                    assert.strictEqual(await harness.objects.getObjectAsync(`tuya.0.${subDeviceId}`), null);
                    assert.strictEqual(await harness.objects.getObjectAsync(`tuya.0.${subDeviceId}.1`), null);
                    assert.ok(harness.isAdapterRunning());
                })();
            }).timeout(60000);
        });

        suite('Test installation with device groups only', getHarness => {
            it('initialization should finish when all device objects are device groups', () => {
                const harness = getHarness();
                return (async () => {
                    await harness.objects.setObjectAsync('tuya.0.groups.1', {
                        type: 'device',
                        common: { name: 'Group' },
                        native: { id: 1, name: 'Group' },
                    });
                    await harness.startAdapterAndWait();
                    await waitFor(() => isUdpPortInUse(6666), 'the UDP discovery');
                })();
            }).timeout(60000);
        });

        suite('Test used resources', getHarness => {
            it('the UDP ports of the discovery should be reported to the host', () => {
                const harness = getHarness();
                return (async () => {
                    const instance = await harness.objects.getObjectAsync('system.adapter.tuya.0');
                    assert.strictEqual(instance.common.declareUsedResources, true);

                    const messages = await answerAsHost(harness, () => ({}));
                    await harness.startAdapterAndWait();
                    const registered = () => messages.filter(msg => msg.command === 'registerUsedResource');
                    await waitFor(() => registered().length === 2, 'the registration of both ports');
                    assert.deepStrictEqual(
                        registered()
                            .map(({ message: { type, data, instance } }) => ({ type, data, instance }))
                            .sort((a, b) => a.data.port - b.data.port),
                        [
                            { type: 'udpPort', data: { port: 6666, family: 4 }, instance: 'tuya.0' },
                            { type: 'udpPort', data: { port: 6667, family: 4 }, instance: 'tuya.0' },
                        ],
                    );
                })();
            }).timeout(60000);
        });

        suite('Test used UDP port', getHarness => {
            it('the log should name the instance that holds a UDP port of the discovery', () => {
                const harness = getHarness();
                const socket = dgram.createSocket('udp4');
                return (async () => {
                    await new Promise((resolve, reject) => {
                        socket.once('error', reject);
                        socket.bind(6667, resolve);
                    });
                    const messages = await answerAsHost(harness, msg =>
                        msg.command === 'checkUsedResource'
                            ? {
                                  conflicts: [
                                      {
                                          type: 'udpPort',
                                          data: msg.message.data,
                                          instance: 'other.0',
                                          ts: Date.now(),
                                          isBlocked: true,
                                      },
                                  ],
                              }
                            : {},
                    );
                    await harness.startAdapterAndWait();
                    await waitFor(() => harness.hasLog('UDP port 6667 is used by other.0'), 'the holder in the log');
                    const checks = messages.filter(msg => msg.command === 'checkUsedResource');
                    assert.deepStrictEqual(
                        checks.map(({ message: { type, data } }) => ({ type, data })),
                        [{ type: 'udpPort', data: { port: 6667, family: 4 } }],
                    );
                })().finally(() => socket.close());
            }).timeout(60000);
        });

        suite('Test settings of the old admin dialog', getHarness => {
            it('stored cloud credentials should set storeCloudCredentials', () => {
                const harness = getHarness();
                return (async () => {
                    // the flag is set and the adapter waits for its restart, so it does not log in
                    await harness.changeAdapterConfig('tuya', {
                        native: {
                            cloudUsername: 'user@example.com',
                            cloudPassword: 'secret',
                            storeCloudCredentials: false,
                        },
                    });
                    await harness.startAdapterAndWait();
                    await waitFor(
                        async () =>
                            (await harness.objects.getObjectAsync('system.adapter.tuya.0')).native
                                .storeCloudCredentials === true,
                        'storeCloudCredentials',
                    );
                })();
            }).timeout(60000);
        });
    },
});

describe('stringifyRedacted()', () => {
    const { stringifyRedacted } = require('../build/lib/redact');

    it('should replace secrets at any depth and keep the other values', () => {
        const text = stringifyRedacted({
            devId: 'abc',
            localKey: '0123456789abcdef',
            cloudPassword: 'secret',
            list: [{ localKey: 'fedcba9876543210', name: 'plug' }],
            headers: { access_token: 'token', client_id: 'id', t: '1700000000000' },
            bizData: { devId: 'abc', token: 'IsQlk3pa' },
            empty: { localKey: '' },
        });
        assert.deepStrictEqual(JSON.parse(text), {
            devId: 'abc',
            localKey: '***',
            cloudPassword: '***',
            list: [{ localKey: '***', name: 'plug' }],
            headers: { access_token: '***', client_id: '***', t: '1700000000000' },
            bizData: { devId: 'abc', token: '***' },
            empty: { localKey: '' },
        });
    });
});
