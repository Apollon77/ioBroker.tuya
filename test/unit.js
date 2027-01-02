'use strict';

const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { objectHelper } = require('@apollon/iobroker-tools');
const { utils } = require('@iobroker/testing');

describe('TuyaAdapter unit tests', () => {
    const adapterCorePath = require.resolve('@iobroker/adapter-core');
    const mainPath = path.resolve(__dirname, '../build/main.js');
    let originalAdapterCoreCache;

    before(() => {
        originalAdapterCoreCache = require.cache[adapterCorePath];
        const mocks = utils.unit.createMocks({});

        class MockAdapter extends EventEmitter {
            constructor(options = {}) {
                super();
                Object.assign(this, mocks.adapter);
                this.namespace = `${options.name || 'tuya'}.0`;
                this.config = options.native || {};
                this.setTimeout = setTimeout.bind(global);
                this.clearTimeout = clearTimeout.bind(global);
                this.setInterval = setInterval.bind(global);
                this.clearInterval = clearInterval.bind(global);
                this.delObjectAsync = this.delObjectAsync || (async () => {});
                this.getStateAsync = this.getStateAsync || (async () => null);
                this.setObjectNotExistsAsync = this.setObjectNotExistsAsync || (async () => ({ id: '' }));
                this.extendObjectAsync = this.extendObjectAsync || (async () => ({ id: '' }));
                this.getObjectAsync = this.getObjectAsync || (async () => null);
            }
        }

        require.cache[adapterCorePath] = {
            id: adapterCorePath,
            filename: adapterCorePath,
            loaded: true,
            exports: {
                Adapter: MockAdapter,
                EXIT_CODES: originalAdapterCoreCache?.exports?.EXIT_CODES || {},
            },
        };
        delete require.cache[mainPath];
    });

    after(() => {
        delete require.cache[mainPath];
        if (originalAdapterCoreCache) {
            require.cache[adapterCorePath] = originalAdapterCoreCache;
        } else {
            delete require.cache[adapterCorePath];
        }
    });

    it('removeSingleDevice() clears localKey, version, and ip so initDevice() does not restore them', async () => {
        const createAdapter = require(mainPath);
        const adapter = createAdapter();
        objectHelper.init(adapter);
        adapter.connectDevice = () => {};

        const deviceId = 'dev1234567890';
        const oldLocalKey = 'oldKey1234567890';
        const oldVersion = '3.3';
        const oldIp = '192.168.1.10';

        adapter.knownDevices[deviceId] = {
            data: {
                gwId: deviceId,
                productKey: 'prodKey123',
                localKey: oldLocalKey,
                version: oldVersion,
                ip: oldIp,
            },
            localKey: oldLocalKey,
            version: oldVersion,
            ip: oldIp,
            errorcount: 0,
        };
        adapter.discoveredEncryptedDevices[oldIp] = true;

        await adapter.removeSingleDevice(deviceId);

        assert.strictEqual(adapter.knownDevices[deviceId].localKey, '');
        assert.strictEqual(adapter.knownDevices[deviceId].version, '');
        assert.strictEqual(adapter.knownDevices[deviceId].ip, '');
        assert.strictEqual(adapter.discoveredEncryptedDevices[oldIp], undefined);

        const broadcastData = {
            gwId: deviceId,
            productKey: 'prodKey123',
            ip: '192.168.1.20',
        };
        await adapter.initDevice(deviceId, 'prodKey123', broadcastData, ['name'], true);

        assert.strictEqual(adapter.knownDevices[deviceId].localKey, '');
        assert.strictEqual(adapter.knownDevices[deviceId].version, '');
        assert.strictEqual(adapter.knownDevices[deviceId].data.localKey, '');
        assert.strictEqual(adapter.knownDevices[deviceId].data.version, '');
        assert.strictEqual(adapter.knownDevices[deviceId].ip, '192.168.1.20');
    });
});
