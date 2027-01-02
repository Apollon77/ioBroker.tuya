import { createHash } from 'node:crypto';
import { createSocket, type Socket } from 'node:dgram';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';

import { objectHelper, type ObjectHelperStateChangeCallback } from '@apollon/iobroker-tools';
import * as utils from '@iobroker/adapter-core';
import extend from 'extend';
import finalhandler from 'finalhandler';
import type * as MitmProxyModule from 'http-mitm-proxy';
import type * as QRCodeModule from 'qrcode';
import serveStatic from 'serve-static';
import TuyaDevice from 'tuyapi';
import { CommandType, MessageParser, type Packet } from 'tuyapi/lib/message-parser.js';

import type * as AppCloudModule from './lib/appcloud';
import { stringifyRedacted } from './lib/redact';
import { TuyaDeviceManagement, type DeviceConnectionInfo, type DeviceConnectionSettings } from './lib/deviceManager';
import { getBitmapLogic, getEnhancedLogic, type EnhancedState } from './lib/enhanced_logic';
import { getObjectsForData, getObjectsForSchema, isHalfDegreeDatapoint, SchemaMapper } from './lib/mapper';
import type * as TuyaMqttApiModule from './lib/tuya/lib/tuyamqttapi';
import type * as TuyaShOpenApiModule from './lib/tuya/lib/tuyashopenapi';
import type {
    CloudDeviceGroup,
    CloudLocation,
    CloudScene,
    CloudSchemaInfo,
    CloudSyncMessage,
    DatapointDefinition,
    DeviceInfo,
    DpValue,
    Dps,
    EnhancedValueHandler,
    KnownDevice,
    LocalDeviceData,
    LocalTuyaDevice,
    LocalTuyaDeviceConstructor,
    MqttMessage,
    MqttStatus,
    ProxyResponse,
    SchemaDefinition,
    StartProxyMessage,
    SyncResult,
    TuyaDeviceData,
    ValueHandler,
} from './lib/types';

type AppCloud = AppCloudModule.AppCloud;
type LoginCallback = AppCloudModule.LoginCallback;
type TuyaOpenMQ = TuyaMqttApiModule.TuyaOpenMQ;
type OpenMqMessageData = TuyaMqttApiModule.OpenMqMessageData;

/** First delay of a new connection attempt to a device that was given up because of too many errors */
const CONNECT_RETRY_DELAY = 5 * 60 * 1000;
/** The delay doubles with every failed attempt up to this */
const CONNECT_RETRY_MAX_DELAY = 60 * 60 * 1000;

const UDP_KEY_STRING = 'yGAdlopoPVldABfn';
const UDP_KEY = createHash('md5').update(UDP_KEY_STRING, 'utf8').digest();

const IP_REGEX =
    /^(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$/;

/** tuyapi accepts only local keys of this length */
const LOCAL_KEY_LENGTH = 16;

/** The bundled typings of tuyapi are incomplete, see `LocalTuyaDevice` */
const LocalDevice = TuyaDevice as unknown as LocalTuyaDeviceConstructor;

/** Callback that is called when initialization of a device is done (or skipped) */
type InitCallback = () => void | Promise<void>;

/** The parts of the Sentry SDK that are used */
interface SentryScope {
    setLevel(level: string): void;
    setExtra(key: string, value: unknown): void;
}
interface SentryObject {
    withScope(callback: (scope: SentryScope) => void): void;
    captureMessage(message: string, level?: string): void;
}

/** Result of starting the proxy, see `startProxy()` */
type ProxyStartResult = { qrcodeCert: string; certUrl?: string } | { success: true };

/** Parameters of the commands of admin/jsonConfig.json */
interface AdminLanguageMessage {
    lang?: ioBroker.Languages;
}
interface AdminCloudSyncMessage extends Partial<CloudSyncMessage> {
    _cloudUsername?: string;
    _cloudPassword?: string;
    storeCloudCredentials?: boolean;
}

function handleValueChangeCorrections(
    value: ioBroker.StateValue | undefined,
    native: Partial<DatapointDefinition['native']>,
): ioBroker.StateValue | undefined {
    if (isHalfDegreeDatapoint(native ?? {})) {
        value = (value as number) / 2;
    }
    return value;
}

function handleSetValueCorrections(
    value: ioBroker.StateValue | undefined,
    native: Partial<DatapointDefinition['native']>,
): ioBroker.StateValue | undefined {
    if (isHalfDegreeDatapoint(native ?? {})) {
        value = (value as number) * 2;
    }
    return value;
}

/** Same as `list.forEach()` in JS: throws if the cloud did not deliver a list */
function requireList<T>(list: T[] | undefined, what: string): T[] {
    if (!list) {
        throw new TypeError(`No ${what} received`);
    }
    return list;
}

function sprintf(format: string, ...args: (string | number)[]): string {
    let i = 0;
    return format.replace(/%s/g, () => String(args[i++]));
}

/** Returns the payload of a UDP broadcast if it is the data of a device */
function getDevicePayload(packet: Packet | undefined): TuyaDeviceData | null {
    const payload = packet?.payload;
    if (!payload || typeof payload !== 'object' || Buffer.isBuffer(payload) || !payload.gwId) {
        return null;
    }
    return payload;
}

class TuyaAdapter extends utils.Adapter {
    private server: Socket | null = null;
    private serverEncrypted: Socket | null = null;
    private proxyServer: MitmProxyModule.Proxy | null = null;
    private staticServer: Server | null = null;
    private proxyStopTimeout: ioBroker.Timeout | null | undefined = null;
    /** URL and QR code of the certificate of the running proxy, for the admin dialog */
    private proxyCertificate: { certUrl: string; qrcodeCert: string } | null = null;
    /** Result of the proxy synchronization started by the admin dialog, until it was shown */
    private proxyResult: SyncResult | null = null;
    /**
     * Answers the admin request that waits for the result of the proxy sync (`getProxyResult`, `adminStartProxy`).
     * The cloud syncs pass their own callback, so a sync never answers the request of another one.
     */
    private proxyResultCallback: ((result: SyncResult) => void) | null = null;
    private mitm: typeof MitmProxyModule | null = null;

    private readonly knownDevices: Record<string, KnownDevice> = {};
    /** Bitmap objects that were already cleaned up by `removeBitmapRangeFields()` */
    private readonly bitmapObjectsChecked = new Set<string>();
    private readonly nodeToDeviceMap: Record<string, Record<string, string>> = {};
    private readonly deviceGroups: Record<string, CloudDeviceGroup> = {};
    /** Encrypted UDP broadcasts by IP, `true` once a device was initialized for the IP */
    private discoveredEncryptedDevices: Record<string, Buffer | true> = {};
    private readonly valueHandler: Record<string, ValueHandler> = {};
    private readonly enhancedValueHandler: Record<string, Record<string, EnhancedValueHandler>> = {};
    /** Value of info.connection (`connected` is already used by the adapter class) */
    private connectionState: boolean | null = null;
    private connectedCount = 0;
    private adapterInitDone = false;
    private appCloudApi: AppCloud | null = null;
    /** Location (group) ID of the Tuya app by device ID */
    private readonly cloudDeviceGroups: Record<string, number | string> = {};
    private cloudPollingTimeout: ioBroker.Timeout | null | undefined = null;
    private readonly cloudGroupPollingTimeouts: Record<
        string,
        { timeout: ioBroker.Timeout | undefined; ignoreMqtt: boolean } | null | undefined
    > = {};
    private cloudPollingErrorCounter = 0;
    private cloudMqtt: TuyaOpenMQ | null = null;
    private lastMqttMessage = Date.now();
    private isStopping = false;
    private schemaCleanupInterval: ioBroker.Interval | null | undefined = null;
    private sentry: SentryObject | null = null;
    private readonly mapper: SchemaMapper;
    /** Answers the `dm:*` messages of the device manager tab of admin */
    private readonly deviceManagement: TuyaDeviceManagement;
    private readonly translations: Partial<Record<ioBroker.Languages, Record<string, string>>> = {};

    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({
            ...options,
            name: 'tuya',
        });

        this.mapper = new SchemaMapper(message => this.log.warn(message));
        this.deviceManagement = new TuyaDeviceManagement(this);

        this.on('unload', callback => this.onUnload(callback));
        this.on('stateChange', (id, state) => this.onStateChange(id, state));
        this.on('message', msg => this.onMessage(msg));
        this.on('ready', () => {
            if (this.supportsFeature?.('PLUGINS')) {
                const sentryInstance = this.getPluginInstance('sentry');
                if (sentryInstance) {
                    this.sentry = sentryInstance.getSentryObject();
                }
            }
            return this.onReady();
        });
    }

    private setConnected(isConnected: boolean): void {
        if (!isConnected && (this.cloudMqtt || this.cloudPollingTimeout)) {
            isConnected = true;
        }
        if (this.connectionState !== isConnected) {
            this.connectionState = isConnected;
            void this.setState('info.connection', this.connectionState, true, err => {
                // analyse if the state could be set (because of permissions)
                if (err) {
                    this.log.warn(`Can not update connected state: ${err}`);
                } else {
                    this.log.debug(`connected set to ${this.connectionState}`);
                }
            });
        }
    }

    private onUnload(callback: () => void): void {
        this.isStopping = true;
        this.clearInterval(this.schemaCleanupInterval ?? undefined);
        try {
            if (this.cloudMqtt) {
                try {
                    this.cloudMqtt.stop();
                    this.cloudMqtt = null;
                } catch (err) {
                    this.log.error(`Cannot stop cloud mqtt: ${err}`);
                }
            }
            if (this.cloudPollingTimeout) {
                this.clearTimeout(this.cloudPollingTimeout);
                // else setConnected(false) below keeps info.connection true
                this.cloudPollingTimeout = null;
            }
            for (const id in this.cloudGroupPollingTimeouts) {
                if (this.cloudGroupPollingTimeouts[id]) {
                    this.clearTimeout(this.cloudGroupPollingTimeouts[id].timeout);
                }
            }
            this.appCloudApi = null;
            this.stopAll();
            this.stopProxy();
            this.setConnected(false);
            // adapter-core refuses this.setTimeout() while the adapter is unloading, so the global timer is used here
            setTimeout(callback, 3000);
        } catch {
            callback();
        }
    }

    private onStateChange(id: string, state: ioBroker.State | null | undefined): void {
        // Warning, state can be null if it was deleted
        this.log.debug(`stateChange ${id} ${JSON.stringify(state)}`);
        objectHelper.handleStateChange(id, state);
    }

    private stopAll(): void {
        if (this.server) {
            try {
                this.server.close();
            } catch {
                // ignore
            }
        }
        this.server = null;
        if (this.serverEncrypted) {
            try {
                this.serverEncrypted.close();
            } catch {
                // ignore
            }
        }
        this.serverEncrypted = null;
        if (this.proxyStopTimeout) {
            this.clearTimeout(this.proxyStopTimeout);
            this.proxyStopTimeout = null;
        }
        for (const deviceId in this.knownDevices) {
            if (!Object.prototype.hasOwnProperty.call(this.knownDevices, deviceId)) {
                continue;
            }
            this.disconnectDevice(deviceId);
        }
    }

    /** Same as `appCloudApi.xyz()` in JS: throws if the cloud API is not available (anymore) */
    private requireCloudApi(): AppCloud {
        if (!this.appCloudApi) {
            throw new TypeError('Cloud API is not available');
        }
        return this.appCloudApi;
    }

    private async initScenes(): Promise<void> {
        if (!this.appCloudApi?.groups) {
            return;
        }
        const allScenes: CloudScene[] = [];
        for (const group of this.appCloudApi.groups) {
            if (!this.appCloudApi) {
                return;
            }
            const scenes = await this.appCloudApi.getScenes(group.groupId);
            if (scenes?.length) {
                scenes.forEach(scene => {
                    scene.groupId = group.groupId;
                });
                allScenes.push(...scenes);
            }
        }
        if (allScenes.length) {
            objectHelper.setOrUpdateObject('scenes', {
                type: 'channel',
                common: {
                    name: 'Scenes',
                },
            });
            allScenes.forEach(scene => {
                objectHelper.setOrUpdateObject(
                    `scenes.${scene.id}`,
                    {
                        type: 'state',
                        common: {
                            name: scene.name,
                            type: 'boolean',
                            role: 'button',
                            read: false,
                            write: true,
                        },
                        native: scene,
                    },
                    false,
                    async value => {
                        if (!value) {
                            return;
                        }
                        this.log.debug(`Scene ${scene.id} triggered`);
                        try {
                            await this.requireCloudApi().triggerScene(scene.groupId, scene.id);
                        } catch (err) {
                            this.log.error(`Cannot trigger scene ${scene.id}: ${err.message}`);
                        }
                    },
                );
            });
            return new Promise(resolve => objectHelper.processObjectQueue(() => resolve()));
        }
    }

    /**
     * Creates the value handler that converts the value of a datapoint of a device group.
     * The default handler differs from the one of devices - this has always been so.
     */
    private createDeviceGroupStates(
        deviceGroup: CloudDeviceGroup,
        deviceGroupId: string,
        objs: DatapointDefinition[],
        preserveFields: string[],
    ): number[] {
        const dpIdList: number[] = [];
        const deviceWriteObjDetails: Record<string, DatapointDefinition> = {};
        const values = deviceGroup.dps;

        objs.forEach(obj => {
            const id = obj.id!;
            dpIdList.push(parseInt(String(id), 10));
            delete obj.id;
            const native = obj.native!;
            delete obj.native;
            let onChange: ObjectHelperStateChangeCallback | undefined;
            if (obj.write) {
                deviceWriteObjDetails[id] = obj;
                this.log.debug(`Devicegroup ${deviceGroupId} Register onChange for ${id}`);
                onChange = async (value: ioBroker.StateValue | undefined): Promise<void> => {
                    /*this.log.debug(`Devicegroup ${deviceGroupId} onChange triggered for ${id} and value ${JSON.stringify(value)} - send to ${deviceGroup.children && deviceGroup.children.length} devices`);
                    if (deviceGroup.children && deviceGroup.children.length) {
                        for (const childId of deviceGroup.children) {
                            const stateId = `${this.namespace}.${childId}.${id}`;
                            objectHelper.handleStateChange(stateId, {val: value, ack: false});
                        }
                        this.pollDeviceGroup(deviceGroup.id, 5000);
                    }*/
                    if (!this.appCloudApi) {
                        return;
                    }

                    this.log.debug(
                        `Devicegroup ${deviceGroupId} onChange triggered for ${id} and value ${JSON.stringify(value)} - set value via Cloud or group`,
                    );

                    if (obj.scale) {
                        value = (value as number) * Math.pow(10, obj.scale);
                    } else if (obj.states) {
                        value = obj.states[String(value)];
                    }
                    value = handleSetValueCorrections(value, native);

                    const dps: Dps = {};
                    dps[id] = value as DpValue;
                    await this.appCloudApi.setDeviceGroupDps(deviceGroup.gid, deviceGroup.id, dps);
                    this.pollDeviceGroup(deviceGroup.id, 5000);
                    if (deviceGroup.children?.length) {
                        for (const childId of deviceGroup.children) {
                            this.pollDevice(childId, 5000);
                        }
                        this.pollDeviceGroup(deviceGroup.id, 5000);
                    }
                };
            }
            const stateId = `${deviceGroupId}.${id}`;
            if (obj.scale) {
                const scale = obj.scale;
                this.valueHandler[stateId] = value => {
                    if (value === undefined) {
                        return undefined;
                    }
                    let result: ioBroker.StateValue | undefined =
                        Math.floor((value as number) * Math.pow(10, -scale) * 100) / 100;
                    result = handleValueChangeCorrections(result, native);
                    return result;
                };
                values[id] = this.valueHandler[stateId](values[id]) as DpValue;
            } else if (obj.states) {
                const states = obj.states;
                this.valueHandler[stateId] = value => {
                    if (value === undefined) {
                        return undefined;
                    }
                    for (const key in states) {
                        if (!Object.prototype.hasOwnProperty.call(states, key)) {
                            continue;
                        }
                        if (states[key] === value) {
                            return parseInt(key);
                        }
                    }
                    this.log.warn(
                        `Devicegroup ${deviceGroupId}.${id}: Value from device not defined in Schema: ${value}`,
                    );
                    return null;
                };
                values[id] = this.valueHandler[stateId](values[id]) as DpValue;
            }
            if (obj.encoding) {
                const dpEncoding = obj.encoding;
                if (!this.valueHandler[stateId]) {
                    this.valueHandler[stateId] = value => this.decodeValue(value, dpEncoding, stateId);
                    values[id] = this.valueHandler[stateId](values[id]) as DpValue;
                }
                delete obj.encoding;
            }
            if (!this.valueHandler[stateId]) {
                this.valueHandler[stateId] = value => {
                    if (obj.type === 'boolean') {
                        return !value || value === 'false' ? false : true;
                    } else if (obj.type === 'number') {
                        // parseFloat() converts the corrected number to a string first, like in JS
                        return parseFloat(handleValueChangeCorrections(value, native) as string);
                    }
                    return value;
                };
            }
            objectHelper.setOrUpdateObject(
                stateId,
                {
                    type: 'state',
                    common: obj,
                    native,
                },
                deviceGroup.dpName?.[id] ? [] : preserveFields,
                values[id],
                onChange,
            );

            this.createEnhancedStates(
                deviceGroupId,
                id,
                obj,
                native,
                values[id],
                deviceGroup.dpName?.[id] ? [] : preserveFields,
                true,
            );
        });
        return dpIdList;
    }

    /** Converts encoded (e.g. base64) datapoint values, see the value handlers */
    private decodeValue(
        value: DpValue | undefined,
        dpEncoding: string,
        stateId: string,
    ): ioBroker.StateValue | undefined {
        if (typeof value !== 'string') {
            return value;
        }
        try {
            switch (dpEncoding) {
                case 'base64': {
                    let convertedValue = Buffer.from(value, 'base64').toString('ascii');

                    if (convertedValue.match(/[^\x20-\x7E]+/g)) {
                        convertedValue = value;
                    }
                    return convertedValue;
                }
                default:
                    this.log.info(`Unsupported encoding ${dpEncoding} for ${stateId}`);
                    return value;
            }
        } catch (err) {
            this.log.info(`Error while decoding ${dpEncoding} for ${stateId}: ${err.message}`);
            return value;
        }
    }

    /**
     * Creates the additional states (RGB, phases, bitmaps, ...) of a datapoint
     *
     * @param parentId device ID or `groups.<id>` of a device group
     * @param id datapoint ID
     * @param obj definition of the datapoint
     * @param native schema definition of the datapoint
     * @param value current value of the datapoint
     * @param preserveFields fields of common that are not overwritten
     * @param isGroup if it is a device group: the values are converted with `isGroupValue`
     */
    private createEnhancedStates(
        parentId: string,
        id: number | string,
        obj: DatapointDefinition,
        native: NonNullable<DatapointDefinition['native']>,
        value: ioBroker.StateValue | undefined,
        preserveFields: string[],
        isGroup: boolean,
    ): void {
        let enhancedLogicList: EnhancedState[] = getEnhancedLogic(id, native.code) || [];
        if (native?.property?.type === 'bitmap') {
            enhancedLogicList = [...enhancedLogicList, ...getBitmapLogic(id, native)];
        }
        enhancedLogicList.forEach(enhancedLogicData => {
            enhancedLogicData.common.read = obj.read;
            enhancedLogicData.common.write = enhancedLogicData.common.write
                ? obj.write
                : enhancedLogicData.common.write;
            enhancedLogicData.common.name = `${obj.name} ${enhancedLogicData.common.name}`;

            const enhancedStateId = `${parentId}.${id}${enhancedLogicData.namePostfix}`;

            let onEnhancedChange: ObjectHelperStateChangeCallback | undefined;
            const onValueChange = enhancedLogicData.onValueChange;
            if (typeof onValueChange === 'function') {
                onEnhancedChange = async value => {
                    const dps = isGroup ? onValueChange(value, true) : onValueChange(value);
                    this.log.debug(
                        `${isGroup ? `Devicegroup ${parentId}` : parentId} onChange triggered for ${enhancedStateId} and value ${JSON.stringify(value)} leading to dps ${JSON.stringify(dps)}`,
                    );
                    if (!dps) {
                        return;
                    }
                    for (const dpId of Object.keys(dps)) {
                        await this.setState(`${parentId}.${dpId}`, dps[dpId], false);
                    }
                };
            }
            let enhancedValue = value;
            const onDpSet = enhancedLogicData.onDpSet;
            if (typeof onDpSet === 'function') {
                enhancedValue = isGroup ? onDpSet(enhancedValue, true) : onDpSet(enhancedValue);
                const handlerId = `${parentId}.${id}`;
                this.enhancedValueHandler[handlerId] = this.enhancedValueHandler[handlerId] || {};
                this.enhancedValueHandler[handlerId][enhancedLogicData.namePostfix] = {
                    id: enhancedStateId,
                    handler: onDpSet,
                };
            }

            objectHelper.setOrUpdateObject(
                enhancedStateId,
                {
                    type: 'state',
                    common: enhancedLogicData.common,
                },
                preserveFields,
                enhancedValue,
                onEnhancedChange,
            );
        });
    }

    /**
     * Writes the converted value of a datapoint and of its additional states
     *
     * @param stateId ID of the state
     * @param value value as received from the device or the cloud
     * @param isGroupValue if the value belongs to a device group
     * @param timestamp if given (MQTT), the states are written as state object with `ts`
     * @param timestamp.ts timestamp of the value, may be undefined (then js-controller uses "now")
     */
    private setDatapointValue(
        stateId: string,
        value: DpValue | undefined,
        isGroupValue?: boolean,
        timestamp?: { ts: number | undefined },
    ): void {
        let convertedValue: ioBroker.StateValue | undefined = value;
        if (this.valueHandler[stateId]) {
            convertedValue = this.valueHandler[stateId](value);
        }
        if (!timestamp) {
            void this.setState(stateId, convertedValue as ioBroker.StateValue, true);
        } else {
            void this.setState(stateId, { val: convertedValue as ioBroker.StateValue, ts: timestamp.ts, ack: true });
        }
        if (this.enhancedValueHandler[stateId]) {
            for (const subId of Object.keys(this.enhancedValueHandler[stateId])) {
                const handler = this.enhancedValueHandler[stateId][subId];
                const enhancedValue = isGroupValue
                    ? handler.handler(convertedValue, true)
                    : handler.handler(convertedValue);
                if (!timestamp) {
                    void this.setState(handler.id, enhancedValue, true);
                } else {
                    void this.setState(handler.id, {
                        val: enhancedValue,
                        ts: timestamp.ts,
                        ack: true,
                    });
                }
            }
        }
    }

    private async initDeviceGroups(): Promise<void> {
        if (!this.appCloudApi?.groups) {
            return;
        }
        for (const group of this.appCloudApi.groups) {
            if (!this.appCloudApi) {
                return;
            }
            const deviceGroupData = await this.appCloudApi.getGroupDeviceGroups(group.groupId);
            if (!deviceGroupData?.length) {
                continue;
            }
            for (const deviceGroup of deviceGroupData) {
                this.deviceGroups[deviceGroup.id] = deviceGroup;
                this.deviceGroups[deviceGroup.id].gid = group.groupId;
            }

            if (!this.appCloudApi) {
                return;
            }
            const deviceGroupRelationData = await this.appCloudApi.getGroupDeviceGroupRelations(group.groupId);
            if (!deviceGroupRelationData?.['5'] || !Array.isArray(deviceGroupRelationData['5'])) {
                continue;
            }
            deviceGroupRelationData['5'].forEach(relation => {
                const id = relation.id;
                const devicesInGroup: string[] = [];
                if (relation.children?.['6'] && Array.isArray(relation.children['6'])) {
                    relation.children['6'].forEach(child => devicesInGroup.push(child.id));
                }
                if (devicesInGroup.length && this.deviceGroups[id]) {
                    this.deviceGroups[id].children = devicesInGroup;
                }
            });
        }
        if (!Object.keys(this.deviceGroups).length) {
            return;
        }

        objectHelper.setOrUpdateObject('groups', {
            type: 'channel',
            common: {
                name: 'groups',
            },
        });

        const preserveFields = ['name'];

        for (const devGroupId of Object.keys(this.deviceGroups)) {
            const deviceGroup = this.deviceGroups[devGroupId];
            const deviceGroupId = `groups.${deviceGroup.id}`;
            if (!deviceGroup.children?.length) {
                continue;
            }

            const groupSchema = deviceGroup.productId ? this.mapper.getSchema(deviceGroup.productId) : null;
            let objs: DatapointDefinition[];
            if (groupSchema) {
                this.log.debug(
                    `Devicegroup ${deviceGroupId}: Use following Schema for ${deviceGroup.productId}: ${JSON.stringify(groupSchema)}`,
                );
                objs = getObjectsForSchema(groupSchema.schema, groupSchema.schemaExt, deviceGroup.dpName);
            } else {
                this.log.info(`Devicegroup ${deviceGroupId}: No schema exists, init basic states ...`);
                objs = getObjectsForData(deviceGroup.dps, true);
            }
            this.log.debug(`Devicegroup ${deviceGroupId}: Objects ${JSON.stringify(objs)}`);

            const dpIdList = this.createDeviceGroupStates(deviceGroup, deviceGroupId, objs, preserveFields);

            deviceGroup.groupSchema = groupSchema;
            deviceGroup.dpIdList = dpIdList;
            objectHelper.setOrUpdateObject(
                deviceGroupId,
                {
                    type: 'device',
                    common: {
                        name: deviceGroup.name || `Group ${deviceGroup.id}`,
                    },
                    native: deviceGroup,
                },
                deviceGroup.name ? preserveFields : undefined,
            );
        }
        return new Promise(resolve =>
            objectHelper.processObjectQueue(async () => {
                for (const deviceGroup of Object.values(this.deviceGroups)) {
                    if (deviceGroup.children?.length && deviceGroup.groupSchema) {
                        await this.removeBitmapRangeFields(`groups.${deviceGroup.id}`, deviceGroup.groupSchema.schema);
                    }
                }
                // The polling of a device group is not started here: it starts after the first write to the group
                // and then repeats in the cloud polling interval until a request fails
                // for (const deviceGroupId of Object.keys(this.deviceGroups)) {
                //     this.pollDeviceGroup(deviceGroupId, this.config.cloudPollingInterval * Math.random() + 5);
                // }
                resolve();
            }),
        );
    }

    /**
     * Bitmap datapoints are bit fields, so unit/min/max/scale do not apply (see `getObjectsForSchema()`). Older versions
     * copied them from broken product schemas into the objects, and `extendObject` does not remove fields, so they
     * are removed once per object.
     *
     * @param baseId ID of the device or device group (without namespace)
     * @param schema schema of the device
     */
    private async removeBitmapRangeFields(
        baseId: string,
        schema: SchemaDefinition[] | false | undefined,
    ): Promise<void> {
        if (!Array.isArray(schema)) {
            return;
        }
        for (const def of schema) {
            if (def?.property?.type !== 'bitmap') {
                continue;
            }
            const id = `${baseId}.${def.id}`;
            if (this.bitmapObjectsChecked.has(id)) {
                continue;
            }
            this.bitmapObjectsChecked.add(id);
            try {
                const obj = await this.getObjectAsync(id);
                if (!obj?.common) {
                    continue;
                }
                const common = obj.common as Partial<Record<'unit' | 'min' | 'max' | 'scale', unknown>>;
                let changed = false;
                for (const key of ['unit', 'min', 'max', 'scale'] as const) {
                    if (key in common) {
                        delete common[key];
                        changed = true;
                    }
                }
                if (changed) {
                    this.log.debug(`${id}: Remove unit/min/max/scale from bitmap object`);
                    await this.setObjectAsync(id, obj);
                }
            } catch (err) {
                this.log.warn(`${id}: Cannot clean up bitmap object: ${(err as Error).message}`);
            }
        }
    }

    private async sendLocallyOrCloud(
        deviceId: string,
        physicalDeviceId: string,
        id: number | string,
        value: ioBroker.StateValue | undefined | Dps,
        forceCloud?: boolean,
        noPolling?: boolean,
    ): Promise<unknown> {
        let dps: Dps = {};
        if (id === 'multiple') {
            dps = value as Dps;
        } else {
            dps[id] = value as DpValue;
        }

        if (!this.knownDevices[physicalDeviceId]) {
            return null;
        }

        const physicalDevice = this.knownDevices[physicalDeviceId].device;
        if (forceCloud !== true && physicalDevice && this.knownDevices[physicalDeviceId].connected) {
            try {
                const res = await physicalDevice.set({
                    cid: this.knownDevices[deviceId]?.cid,
                    multiple: true,
                    data: dps,
                    devId: deviceId,
                });
                this.log.debug(
                    `${deviceId}.${id}: set value ${JSON.stringify(value)} via ${physicalDeviceId} (Local): res=${JSON.stringify(res)}`,
                );
                if (!noPolling) {
                    this.pollDevice(deviceId, 2000);
                    this.pollDevice(physicalDeviceId, 2000);
                }
                return res;
            } catch (err) {
                this.log.warn(`${deviceId}.${id}: ${err.message}.${this.appCloudApi ? ' Try to use cloud.' : ''}`);
            }
        }
        if (this.appCloudApi && forceCloud !== false) {
            try {
                const res = await this.appCloudApi.set(
                    this.cloudDeviceGroups[physicalDeviceId],
                    deviceId,
                    physicalDeviceId,
                    dps,
                );
                this.log.debug(
                    `${deviceId}.${id}: set value ${JSON.stringify(value)} via ${physicalDeviceId} (Cloud): res=${JSON.stringify(res)}`,
                );
                if (!noPolling) {
                    this.scheduleCloudGroupValueUpdate(this.cloudDeviceGroups[physicalDeviceId], 2000);
                }
                return res;
            } catch (err) {
                this.log.warn(
                    // as in JS: the dps of 'multiple' are logged as [object Object]
                    // eslint-disable-next-line @typescript-eslint/no-base-to-string
                    `${deviceId}.${id}: set value ${String(value)} via ${physicalDeviceId} (Cloud) failed: ${err.code} - ${err.message}`,
                );
                if (!noPolling) {
                    this.scheduleCloudGroupValueUpdate(this.cloudDeviceGroups[physicalDeviceId], 2000);
                }
            }
        } else {
            this.log.info(
                `${deviceId} Sending command failed: Local Device communication not initialized and cloud unavailable ...`,
            );
        }
        return null;
    }

    private initDeviceObjects(
        deviceId: string,
        data: TuyaDeviceData,
        objs: DatapointDefinition[],
        values: Dps | undefined,
        preserveFields: string[] | undefined,
    ): number[] {
        if (!values) {
            values = {};
        }
        if (!preserveFields) {
            preserveFields = [];
        }
        const deviceValues = values;
        const dpIdList: number[] = [];
        const physicalDeviceId = data.meshId || deviceId;

        const infraRed = data.infraRed;
        if (infraRed?.keyData?.keyCodeList) {
            infraRed.keyData.keyCodeList.forEach(keyData => {
                const onChange = async (value: ioBroker.StateValue): Promise<void> => {
                    this.log.debug(
                        `${deviceId} onChange triggered for ir-${keyData.key} and value ${JSON.stringify(value)}`,
                    );
                    if (!value) {
                        return;
                    }

                    if (data.dpCodes?.ir_send) {
                        // postData: {"devId":"bf781b021b60e971f5fvka","dps":"{\"201\":\"{\\\"control\\\":\\\"send_ir\\\",\\\"head\\\":\\\"010e0400000000000600100020003000620c4b0c5b\\\",\\\"key1\\\":\\\"002%#000490#000D0010#000100@^\\\",\\\"type\\\":0,\\\"delay\\\":300}\"}","gwId":"bf90851a27705b2de3rwll"}
                        const keyArr = keyData.compressPulse.split(':');
                        const irData = {
                            control: 'send_ir',
                            head: infraRed.keyData.head,
                            key1: `0${keyArr[0]}`,
                            type: 0,
                            delay: 300,
                        };

                        // To send the head/key format locally we need to send it to the physical device
                        await this.sendLocallyOrCloud(
                            physicalDeviceId,
                            physicalDeviceId,
                            data.dpCodes.ir_send.id,
                            JSON.stringify(irData),
                            undefined,
                            true,
                        );
                    } else if (
                        data.dpCodes?.control &&
                        data.dpCodes.key_code &&
                        data.dpCodes.ir_code &&
                        data.dpCodes.type &&
                        data.dpCodes.delay_time
                    ) {
                        const keyArr = keyData.compressPulse.split(':');
                        const dps: Dps = {};
                        dps[data.dpCodes.control.id.toString()] = 'send_ir';
                        dps[data.dpCodes.key_code.id.toString()] = keyArr[0];
                        dps[data.dpCodes.ir_code.id.toString()] = infraRed.keyData.head;
                        dps[data.dpCodes.type.id.toString()] = 0;
                        dps[data.dpCodes.delay_time.id.toString()] = 300;

                        await this.sendLocallyOrCloud(
                            physicalDeviceId,
                            physicalDeviceId,
                            'multiple',
                            dps,
                            undefined,
                            true,
                        );
                    }
                };
                const keyId = keyData.key.replace(this.FORBIDDEN_CHARS, '_').replace(/[ +]/g, '_');
                objectHelper.setOrUpdateObject(
                    `${deviceId}.ir-${keyId}`,
                    {
                        type: 'state',
                        common: {
                            name: keyData.keyName || keyData.key,
                            type: 'boolean',
                            role: 'button',
                            write: true,
                            read: false,
                        },
                        native: keyData,
                    },
                    preserveFields,
                    false,
                    onChange,
                );
            });
        }
        const deviceWriteObjDetails: Record<string, DatapointDefinition> = {};
        objs.forEach(obj => {
            const id = obj.id!;
            dpIdList.push(parseInt(String(id), 10));
            delete obj.id;
            const native = obj.native!;
            delete obj.native;
            let onChange: ObjectHelperStateChangeCallback | undefined;
            if (!data.localKey && !data.meshId) {
                obj.write = false;
            }
            if (obj.write) {
                deviceWriteObjDetails[id] = obj;
                this.log.debug(`${deviceId} Register onChange for ${id}`);
                onChange = async (value: ioBroker.StateValue | undefined): Promise<void> => {
                    this.log.debug(`${deviceId} onChange triggered for ${id} and value ${JSON.stringify(value)}`);

                    if (obj.scale) {
                        value = (value as number) * Math.pow(10, obj.scale);
                    } else if (obj.states) {
                        value = obj.states[String(value)];
                    }
                    value = handleSetValueCorrections(value, native);

                    const parentDpList: (number | string)[] = this.knownDevices[physicalDeviceId]?.dpIdList || [];
                    let sendViaCloud: boolean | undefined;
                    if (data.meshId && data.infraRed?.keyData?.keyCodeList && !parentDpList.includes(id)) {
                        sendViaCloud = true;
                    }
                    await this.sendLocallyOrCloud(deviceId, physicalDeviceId, id, value, sendViaCloud);
                };
            }
            const stateId = `${deviceId}.${id}`;
            if (obj.scale) {
                const scale = obj.scale;
                this.valueHandler[stateId] = value => {
                    if (value === undefined) {
                        return undefined;
                    }
                    let result: ioBroker.StateValue | undefined =
                        Math.floor((value as number) * Math.pow(10, -scale) * 100) / 100;
                    result = handleValueChangeCorrections(result, native);
                    return result;
                };
            } else if (obj.states) {
                const states = obj.states;
                this.valueHandler[stateId] = value => {
                    if (value === undefined) {
                        return undefined;
                    }
                    for (const key in states) {
                        if (!Object.prototype.hasOwnProperty.call(states, key)) {
                            continue;
                        }
                        if (states[key] === value) {
                            return parseInt(key);
                        }
                    }
                    this.log.warn(`${deviceId}.${id}: Value from device not defined in Schema: ${value}`);
                    return null;
                };
            }
            if (obj.encoding) {
                const dpEncoding = obj.encoding;
                if (!this.valueHandler[stateId]) {
                    this.valueHandler[stateId] = value => this.decodeValue(value, dpEncoding, stateId);
                }
                delete obj.encoding;
            }
            if (!this.valueHandler[stateId] && obj.type === 'number') {
                this.valueHandler[stateId] = value => handleValueChangeCorrections(value, native);
            }
            if (this.valueHandler[stateId]) {
                deviceValues[id] = this.valueHandler[stateId](deviceValues[id]) as DpValue;
                this.log.debug(`Corrected value: ${deviceValues[id]}`);
            }
            objectHelper.setOrUpdateObject(
                stateId,
                {
                    type: 'state',
                    common: obj,
                    native,
                },
                data.dpName?.[id] ? [] : preserveFields,
                deviceValues[id],
                onChange,
            );

            this.createEnhancedStates(
                deviceId,
                id,
                obj,
                native,
                deviceValues[id],
                data.dpName?.[id] ? [] : preserveFields,
                false,
            );
        });

        const dpCodes = data.dpCodes;
        if (
            !data.meshId &&
            dpCodes &&
            ((dpCodes.ir_send && dpCodes.ir_study_code) || // 201/202 case
                (dpCodes.control &&
                    dpCodes.study_code &&
                    dpCodes.key_code &&
                    dpCodes.ir_code &&
                    dpCodes.type &&
                    dpCodes.delay_time)) && // 1..13 case
            (!data.infraRed || !data.infraRed.keyData)
        ) {
            // IR Main device
            objectHelper.setOrUpdateObject(
                `${deviceId}.ir-learn`,
                {
                    type: 'state',
                    common: {
                        name: 'Learn IR Code',
                        type: 'boolean',
                        role: 'button',
                        write: true,
                        read: false,
                    },
                },
                preserveFields,
                false,
                async value => {
                    if (!value) {
                        return;
                    }
                    this.log.debug(`${deviceId} Learn IR Code`);
                    if (dpCodes.ir_send) {
                        // Exit study mode in case it's enabled
                        await this.sendLocallyOrCloud(
                            deviceId,
                            physicalDeviceId,
                            dpCodes.ir_send.id,
                            '{"control": "study_exit"}',
                            undefined,
                            true,
                        );
                        await this.sendLocallyOrCloud(
                            deviceId,
                            physicalDeviceId,
                            dpCodes.ir_send.id,
                            '{"control": "study"}',
                            undefined,
                            true,
                        );
                        // Result will be in DP 202 when received
                    } else if (
                        dpCodes.control &&
                        dpCodes.key_code &&
                        dpCodes.ir_code &&
                        dpCodes.type &&
                        dpCodes.delay_time
                    ) {
                        // Exit study mode in case it's enabled
                        await this.sendLocallyOrCloud(
                            deviceId,
                            physicalDeviceId,
                            dpCodes.control.id,
                            'study_exit',
                            undefined,
                            true,
                        );
                        await this.sendLocallyOrCloud(
                            deviceId,
                            physicalDeviceId,
                            dpCodes.control.id,
                            'study',
                            undefined,
                            true,
                        );
                        // Result will be in DP 2 when received
                    }
                },
            );
            objectHelper.setOrUpdateObject(
                `${deviceId}.ir-send`,
                {
                    type: 'state',
                    common: {
                        name: 'Send IR Code',
                        type: 'string',
                        role: 'value',
                        write: true,
                        read: false,
                    },
                },
                preserveFields,
                '',
                async value => {
                    if (!value) {
                        return;
                    }
                    this.log.debug(`${deviceId} Send IR Code: ${value} with Type-Prefix 1`);
                    const code = value.toString();
                    if (dpCodes.ir_send) {
                        const irData = {
                            control: 'send_ir',
                            head: '',
                            key1: `1${code}`,
                            type: 0,
                            delay: 300,
                        };
                        await this.sendLocallyOrCloud(
                            physicalDeviceId,
                            physicalDeviceId,
                            dpCodes.ir_send.id,
                            JSON.stringify(irData),
                            undefined,
                            true,
                        );
                    } else if (dpCodes.control && dpCodes.key_study) {
                        const dps: Dps = {};
                        dps[dpCodes.control.id.toString()] = 'study_key';
                        dps[dpCodes.key_study.id.toString()] = code;
                        // as in JS: throws if the device has no "type" datapoint
                        dps[dpCodes.type.id.toString()] = 0;

                        await this.sendLocallyOrCloud(
                            physicalDeviceId,
                            physicalDeviceId,
                            'multiple',
                            dps,
                            undefined,
                            true,
                        );
                    }
                },
            );
        }
        return dpIdList;
    }

    private pollDevice(deviceId: string | null, overwriteDelay?: number): void {
        if (!deviceId || !this.knownDevices[deviceId] || this.knownDevices[deviceId].stop) {
            return;
        }
        if (!this.knownDevices[deviceId].dpIdList?.length) {
            return;
        }
        if (
            overwriteDelay &&
            (!this.knownDevices[deviceId].connected || this.knownDevices[deviceId].noLocalConnection)
        ) {
            this.scheduleCloudGroupValueUpdate(this.cloudDeviceGroups[deviceId], overwriteDelay);
            return;
        }
        if (!overwriteDelay) {
            overwriteDelay = this.config.pollingInterval * 1000;
        }
        if (this.knownDevices[deviceId].pollingTimeout) {
            this.clearTimeout(this.knownDevices[deviceId].pollingTimeout);
            this.knownDevices[deviceId].pollingTimeout = null;
        }
        // The entry in knownDevices is replaced by initDevice(), so it is always looked up anew
        this.knownDevices[deviceId].pollingTimeout = this.setTimeout(async () => {
            this.knownDevices[deviceId].pollingTimeout = null;

            const physicalDeviceId = this.knownDevices[deviceId].data.meshId || deviceId;
            const physicalDevice = this.knownDevices[physicalDeviceId]?.device;
            if (physicalDevice) {
                const physical = this.knownDevices[physicalDeviceId];
                if (physical.useRefreshToGet && physical.dpIdList) {
                    const cleanedDpIdList = physical.dpIdList.filter(dpId => dpId !== 201 && dpId !== 202);
                    try {
                        if (!physical.refreshDpList) {
                            physical.refreshDpList = physical.dpIdList.filter(el =>
                                physicalDevice._dpRefreshIds.includes(el),
                            );
                        }
                        if (physical.refreshDpList.length) {
                            this.log.debug(
                                `${deviceId} request data via refresh for ${JSON.stringify(physical.refreshDpList)}`,
                            );
                            physical.waitingForRefresh = true;
                            let data: unknown;
                            try {
                                data = await physicalDevice.refresh({
                                    cid: this.knownDevices[deviceId].cid,
                                    requestedDPS: physical.refreshDpList,
                                });
                            } finally {
                                this.knownDevices[physicalDeviceId].waitingForRefresh = false;
                            }
                            this.log.debug(`${deviceId} response from refresh: ${JSON.stringify(data)}`);
                            this.knownDevices[physicalDeviceId].device?.emit('dp-refresh', { dps: data });
                        } else if (cleanedDpIdList.length) {
                            this.log.debug(
                                `${deviceId} request data via set-refresh for ${JSON.stringify(physical.dpIdList)}`,
                            );
                            const data = await physicalDevice.set({
                                cid: this.knownDevices[deviceId].cid,
                                dps: cleanedDpIdList,
                                set: null,
                            });
                            this.log.debug(`${deviceId} response from set-refresh: ${JSON.stringify(data)}`);
                            // this.log.debug(deviceId + ' polling not supported');
                        }
                    } catch (err) {
                        this.log.debug(`${deviceId} error on refresh: ${err.message}`);
                    }
                } else {
                    try {
                        this.log.debug(`${deviceId} request data via get ...`);
                        await physicalDevice.get({ cid: this.knownDevices[deviceId].cid });
                    } catch (err) {
                        // devices that do not answer every query are normal, the next poll asks again
                        const expected = err.code === 'ERR_RESPONSE_TIMEOUT' || err.code === 'ERR_CONNECTION_CLOSED';
                        this.log[expected ? 'debug' : 'warn'](`${deviceId} error on get: ${err.message}`);
                    }
                }
                // the "connected" event of the device starts the polling of the device and its sub devices again
                if (!this.knownDevices[physicalDeviceId]?.connected) {
                    return;
                }
            }
            this.pollDevice(deviceId);
        }, overwriteDelay);
    }

    private pollDeviceGroup(deviceGroupId: string, overwriteDelay?: number): void {
        if (!this.deviceGroups[deviceGroupId]) {
            return;
        }
        if (!this.appCloudApi) {
            this.log.warn(`Device group ${deviceGroupId} cannot be polled because cloud API is not available`);
            return;
        }
        if (!overwriteDelay) {
            overwriteDelay = this.config.cloudPollingInterval * 1000;
        }
        if (this.deviceGroups[deviceGroupId].pollingTimeout) {
            this.clearTimeout(this.deviceGroups[deviceGroupId].pollingTimeout);
            this.deviceGroups[deviceGroupId].pollingTimeout = null;
        }
        this.deviceGroups[deviceGroupId].pollingTimeout = this.setTimeout(async () => {
            this.deviceGroups[deviceGroupId].pollingTimeout = null;
            if (!this.appCloudApi) {
                this.log.warn(`Device group ${deviceGroupId} cannot be polled because cloud API is not available`);
                return;
            }

            let groupData: Awaited<ReturnType<AppCloud['getDeviceGroupData']>>;
            try {
                groupData = await this.appCloudApi.getDeviceGroupData(
                    this.deviceGroups[deviceGroupId].gid,
                    deviceGroupId,
                );
            } catch (err) {
                // an error (e.g. of the relogin) was an unhandled rejection in the timer before
                this.log.warn(`Cannot get data for device group ${deviceGroupId}: ${(err as Error).message}`);
                return;
            }
            if (!groupData || !Array.isArray(groupData)) {
                this.log.warn(`Cannot get data for device group ${deviceGroupId}`);
                return;
            }
            this.log.debug(`Got data for device group ${deviceGroupId}: ${JSON.stringify(groupData)}`);
            for (const dpData of groupData) {
                const id = dpData.dpId;
                const value = dpData.value;
                if (!this.deviceGroups[deviceGroupId].dpIdList!.includes(parseInt(String(id), 10))) {
                    this.log.info(
                        `Group ${deviceGroupId}: Unknown datapoint ${id} with value ${value}. Please resync devices`,
                    );
                    continue;
                }
                this.setDatapointValue(`groups.${deviceGroupId}.${id}`, value, true);
            }
            this.pollDeviceGroup(deviceGroupId);
        }, overwriteDelay);
    }

    private handleReconnect(deviceId: string, delay?: number): void {
        if (!this.knownDevices[deviceId]) {
            return;
        }
        delay = delay || 30000;
        if (this.knownDevices[deviceId].reconnectTimeout) {
            this.clearTimeout(this.knownDevices[deviceId].reconnectTimeout);
            this.knownDevices[deviceId].reconnectTimeout = null;
        }
        if (this.knownDevices[deviceId].stop) {
            return;
        }
        this.knownDevices[deviceId].reconnectTimeout = this.setTimeout(() => {
            const device = this.knownDevices[deviceId].device;
            if (!device) {
                return;
            }
            device.connect().catch(err => {
                // the device was replaced or disconnected while connecting
                if (this.knownDevices[deviceId].device !== device) {
                    return;
                }
                this.knownDevices[deviceId].errorcount++;
                const errorCount = this.knownDevices[deviceId].errorcount;
                if (!this.cloudMqtt && !this.appCloudApi) {
                    this.log.warn(`${deviceId}: Error on Reconnect (${errorCount}): ${err.message}`);
                } else {
                    this.log.info(`${deviceId}: Error on Reconnect (${errorCount}): ${err.message}`);
                }
                this.handleReconnect(deviceId, errorCount < 6 ? errorCount * 10000 : 60000);
            });
        }, delay);
    }

    private connectDevice(deviceId: string, callback?: InitCallback): void {
        if (!this.knownDevices[deviceId].meshId) {
            // only devices without a meshId are real devices
            if (this.knownDevices[deviceId].noLocalConnection) {
                void callback?.();
                return;
            }
            if (!this.knownDevices[deviceId].ip) {
                void this.checkDiscoveredEncryptedDevices(deviceId, callback);
                return;
            }
            this.takeVersionFromStoredBroadcast(deviceId);
            if (this.knownDevices[deviceId].version) {
                this.discoveredEncryptedDevices[this.knownDevices[deviceId].ip] = true;
            }
            if (this.knownDevices[deviceId].device) {
                if (!this.knownDevices[deviceId].connected) {
                    this.handleReconnect(deviceId, 1000);
                }
                void callback?.();
                return;
            }
            this.log.info(
                `${deviceId} Init with IP=${this.knownDevices[deviceId].ip}, Key=${this.knownDevices[deviceId].localKey ? 'set' : 'none'}, Version=${this.knownDevices[deviceId].version}`,
            );
            let device: LocalTuyaDevice;
            try {
                device = new LocalDevice({
                    id: deviceId,
                    key: this.knownDevices[deviceId].localKey || '0000000000000000',
                    ip: this.knownDevices[deviceId].ip,
                    version: this.knownDevices[deviceId].version,
                    nullPayloadOnJSONError: true,
                });
            } catch (err) {
                // tuyapi throws for a local key that is not 16 characters long. The UDP broadcast of a 3.1 device
                // tries it again every few seconds, so the error is logged once per key
                const known = this.knownDevices[deviceId];
                this.log[known.invalidLocalKeyLogged ? 'debug' : 'error'](
                    `${deviceId}: Cannot connect locally: ${err.message}`,
                );
                known.invalidLocalKeyLogged = true;
                void callback?.();
                return;
            }
            this.knownDevices[deviceId].invalidLocalKeyLogged = false;
            this.knownDevices[deviceId].stop = false;
            this.knownDevices[deviceId].device = device;
            // the handlers stay registered on a replaced instance, so they only act for the current one
            const isCurrent = (): boolean => this.knownDevices[deviceId].device === device;

            const handleNewData = (receivedData: unknown): void => {
                if (!isCurrent()) {
                    return;
                }
                this.knownDevices[deviceId].errorcount = 0;
                this.knownDevices[deviceId].connectRetries = 0;
                if (typeof receivedData !== 'object' || !receivedData || !(receivedData as LocalDeviceData).dps) {
                    return;
                }
                const data = receivedData as LocalDeviceData & { dps: Dps };
                this.log.debug(`${deviceId}: Received data: ${JSON.stringify(data)}`);

                if (this.knownDevices[deviceId].deepCheckNextData) {
                    const dataKeys = Object.keys(data.dps);
                    const dummyFieldList = ['1', '2', '3', '101', '102', '103'];
                    if (
                        dataKeys.length === dummyFieldList.length &&
                        !dataKeys.find(key => !dummyFieldList.includes(key) || data.dps[key] !== null)
                    ) {
                        // {"1":null,"2":null,"3":null,"101":null,"102":null,"103":null}
                        this.log.debug(
                            `${deviceId}: Ignore invalid data (Counter: ${this.knownDevices[deviceId].deepCheckNextData})`,
                        );
                        this.knownDevices[deviceId].deepCheckNextData--;
                        return;
                    }
                }

                if (!this.knownDevices[deviceId].objectsInitialized) {
                    this.log.info(`${deviceId}: No schema exists, init basic states ...`);
                    // the received data is used as device data here: so all states are read-only - this has always been so
                    this.knownDevices[deviceId].dpIdList = this.initDeviceObjects(
                        deviceId,
                        data as TuyaDeviceData,
                        getObjectsForData(data.dps, !!this.knownDevices[deviceId].localKey),
                        data.dps,
                        ['name'],
                    );
                    this.knownDevices[deviceId].objectsInitialized = true;
                    objectHelper.processObjectQueue();
                    return;
                }

                let deviceIdToSet: string | null = deviceId;
                if (data.cid && !this.knownDevices[deviceId].meshId) {
                    if (!this.nodeToDeviceMap[deviceId]) {
                        this.log.info(
                            `${deviceId}: Received data for node ${data.cid} for unexpected device. Please resync devices`,
                        );
                        deviceIdToSet = null;
                    } else if (!this.nodeToDeviceMap[deviceId][data.cid]) {
                        this.log.info(`${deviceId}: Received data for unknown node ${data.cid}. Please resync devices`);
                        deviceIdToSet = null;
                    } else {
                        deviceIdToSet = this.nodeToDeviceMap[deviceId][data.cid];
                        this.log.debug(`${deviceId}: Set values on ${deviceIdToSet} for cid ${data.cid}`);
                    }
                }

                if (deviceIdToSet && this.knownDevices[deviceIdToSet]) {
                    for (const id in data.dps) {
                        if (!Object.prototype.hasOwnProperty.call(data.dps, id)) {
                            continue;
                        }
                        const value = data.dps[id];
                        if (!this.knownDevices[deviceIdToSet].dpIdList?.includes(parseInt(id, 10))) {
                            this.log.info(
                                `${deviceIdToSet}: Unknown datapoint ${id} with value ${value}. Please resync devices`,
                            );
                            continue;
                        }
                        this.setDatapointValue(`${deviceIdToSet}.${id}`, value);
                    }
                }
                this.pollDevice(deviceIdToSet); // lets poll in defined interval
            };

            device.on('data', handleNewData);
            device.on('dp-refresh', handleNewData);

            device.on('connected', () => {
                if (!isCurrent()) {
                    // a request that was waiting for the connection connected the replaced instance again
                    device.disconnect();
                    return;
                }
                this.log.debug(`${deviceId}: Connected to device`);
                void this.setState(`${deviceId}.online`, true, true);
                if (this.knownDevices[deviceId].reconnectTimeout) {
                    this.clearTimeout(this.knownDevices[deviceId].reconnectTimeout);
                    this.knownDevices[deviceId].reconnectTimeout = null;
                }
                this.knownDevices[deviceId].connected = true;
                this.connectedCount++;
                if (!this.connectionState) {
                    this.setConnected(true);
                }
                this.pollDevice(deviceId, 1000);
                // sub devices are polled through their gateway, so their polling stops while it is disconnected.
                // The chains start at random times within one interval, so the gateway gets no burst of requests
                for (const subDeviceId of Object.values(this.nodeToDeviceMap[deviceId] || {})) {
                    this.setTimeout(
                        () => this.pollDevice(subDeviceId),
                        Math.random() * this.config.pollingInterval * 1000,
                    );
                }
            });

            device.on('disconnected', () => {
                // disconnectDevice() replaces the instance only after its disconnect, so this event still counts
                if (!isCurrent()) {
                    return;
                }
                this.log.debug(`${deviceId}: Disconnected from device`);
                if (this.knownDevices[deviceId].waitingForRefresh) {
                    this.knownDevices[deviceId].waitingForRefresh = false;
                    //this.knownDevices[deviceId].useRefreshToGet = false;
                    //this.log.debug(`${deviceId}: ... seems like Refresh not supported ... disable`);
                    // TODO check once such a case comes up
                }
                void this.setState(`${deviceId}.online`, false, true);
                if (!this.knownDevices[deviceId].stop) {
                    if (this.knownDevices[deviceId].pollingTimeout) {
                        this.clearTimeout(this.knownDevices[deviceId].pollingTimeout);
                        this.knownDevices[deviceId].pollingTimeout = null;
                    }
                    this.handleReconnect(deviceId);
                }
                if (this.knownDevices[deviceId].connected) {
                    this.knownDevices[deviceId].connected = false;
                    this.connectedCount--;
                }
                if (this.connectionState && this.connectedCount === 0) {
                    this.setConnected(false);
                }
            });

            device.on('error', err => {
                if (!isCurrent()) {
                    return;
                }
                this.log.debug(
                    `${deviceId}: Error from device (${this.knownDevices[deviceId].errorcount}): App still open on your mobile phone? ${String(err)}`,
                );

                if (err === 'json obj data unvalid') {
                    // Special error case!
                    this.knownDevices[deviceId].deepCheckNextData = this.knownDevices[deviceId].deepCheckNextData || 0;
                    this.knownDevices[deviceId].deepCheckNextData++;
                    if (this.knownDevices[deviceId].useRefreshToGet === undefined) {
                        this.knownDevices[deviceId].useRefreshToGet = true;
                        this.pollDevice(deviceId, 100); // next try with refresh
                    }
                }

                if (this.knownDevices[deviceId].errorcount > 5) {
                    // a stopped device (e.g. deleted in the app) is not tried again
                    const stopped = this.knownDevices[deviceId].stop;
                    this.disconnectDevice(deviceId);
                    if (!stopped) {
                        this.scheduleConnectRetry(deviceId);
                    }
                }
            });

            device.connect().catch(err => {
                if (!isCurrent()) {
                    return;
                }
                this.knownDevices[deviceId].errorcount++;
                const errorCount = this.knownDevices[deviceId].errorcount;
                if (!this.cloudMqtt && !this.appCloudApi) {
                    this.log.warn(`${deviceId}: Error on connect (${errorCount}): ${err.message}`);
                } else {
                    this.log.info(`${deviceId}: Error on connect (${errorCount}): ${err.message}`);
                }
                this.handleReconnect(deviceId, errorCount < 6 ? errorCount * 10000 : 60000);
            });

            if (!this.knownDevices[deviceId].localKey) {
                this.log.info(
                    `${deviceId}: No local encryption key available, get data using polling, controlling of device NOT possible. Please sync with App!`,
                );
                this.pollDevice(deviceId);
            }
        } else {
            // sub devices have no connection of their own, so nothing else ends a stop by disconnectDevice()
            this.knownDevices[deviceId].stop = false;
            const gatewayId = this.knownDevices[deviceId].meshId;
            if (gatewayId && this.knownDevices[gatewayId]?.connected) {
                this.pollDevice(deviceId);
            }
        }
        void callback?.();
    }

    /**
     * The encrypted UDP handler checks the known devices only for the first broadcast of an IP. A device that is
     * created later (e.g. by the first cloud sync) takes the protocol version of the broadcast stored for its IP,
     * if the broadcast can be decrypted (UDP key or its local key) and contains its ID. The version of the broadcast
     * replaces a configured one: the device announces its real version.
     */
    private takeVersionFromStoredBroadcast(deviceId: string): void {
        const known = this.knownDevices[deviceId];
        const message = known.ip ? this.discoveredEncryptedDevices[known.ip] : undefined;
        if (!message || message === true || !known.localKey) {
            return;
        }
        const payload = this.decodeEncryptedBroadcast(deviceId, message);
        if (payload?.gwId !== deviceId || !payload.version || payload.version === known.version) {
            return;
        }
        this.log.info(`${deviceId}: Protocol version ${payload.version} found in UDP broadcast`);
        known.version = payload.version;
        known.data.version = payload.version;
        void this.extendObject(deviceId, { native: { version: payload.version } });
    }

    /**
     * After too many errors a device is given up and normally initialized again by its next UDP broadcast
     * (maybe with a new IP). Devices whose broadcasts do not reach the adapter (other subnet, IP set by hand)
     * stayed disconnected until the adapter was restarted, so the connection is tried again after a while.
     */
    private scheduleConnectRetry(deviceId: string): void {
        const known = this.knownDevices[deviceId];
        if (known.retryTimeout) {
            this.clearTimeout(known.retryTimeout);
        }
        const retries = known.connectRetries || 0;
        const delay = Math.min(CONNECT_RETRY_DELAY * 2 ** retries, CONNECT_RETRY_MAX_DELAY);
        known.connectRetries = retries + 1;
        this.log.debug(`${deviceId}: Too many connection errors, try again in ${Math.round(delay / 60000)} min`);
        known.retryTimeout = this.setTimeout(() => {
            // the entry may have been replaced by initDevice() meanwhile, so it is looked up again
            const current = this.knownDevices[deviceId];
            current.retryTimeout = null;
            // re-initialized meanwhile (e.g. by a UDP broadcast) or not wanted anymore
            if (current.device || current.noLocalConnection || !current.ip) {
                return;
            }
            this.log.debug(`${deviceId}: No UDP broadcast received, try to connect to ${current.ip} again`);
            // two attempts (now and after 60 s), then the device is given up again (errorcount > 5)
            current.errorcount = 5;
            this.connectDevice(deviceId);
        }, delay);
    }

    private disconnectDevice(deviceId: string): void {
        this.knownDevices[deviceId].stop = true;
        if (this.knownDevices[deviceId].device) {
            this.knownDevices[deviceId].device.disconnect();
            this.knownDevices[deviceId].device = null;
        }
        if (this.knownDevices[deviceId].reconnectTimeout) {
            this.clearTimeout(this.knownDevices[deviceId].reconnectTimeout);
            this.knownDevices[deviceId].reconnectTimeout = null;
        }
        if (this.knownDevices[deviceId].pollingTimeout) {
            this.clearTimeout(this.knownDevices[deviceId].pollingTimeout);
            this.knownDevices[deviceId].pollingTimeout = null;
        }
        if (this.knownDevices[deviceId].retryTimeout) {
            this.clearTimeout(this.knownDevices[deviceId].retryTimeout);
            this.knownDevices[deviceId].retryTimeout = null;
        }
        // the IP may be undefined: it is then stored as "undefined", like in JS
        const ip = String(this.knownDevices[deviceId].ip);
        if (this.discoveredEncryptedDevices[ip] && !this.knownDevices[deviceId].noLocalConnection) {
            delete this.discoveredEncryptedDevices[ip];
        }
    }

    private async initDevice(
        deviceId: string,
        productKey: string | undefined,
        data: TuyaDeviceData,
        preserveFields?: string[],
        fromDiscovery?: boolean,
        callback?: InitCallback,
        retry?: boolean,
    ): Promise<void> {
        if (!preserveFields) {
            preserveFields = [];
        }

        if (this.knownDevices[deviceId]?.device && fromDiscovery) {
            this.log.debug(`${deviceId}: Device already connected`);
            if (callback) {
                setImmediate(() => void callback());
            }
            return;
        }

        if (this.knownDevices[deviceId]?.waitForDisconnect) {
            this.log.debug(`${deviceId}: Device is waiting for disconnect`);
            if (callback) {
                setImmediate(() => void callback());
            }
            return;
        }

        if (
            this.knownDevices[deviceId] &&
            !fromDiscovery &&
            (this.knownDevices[deviceId].device ||
                this.knownDevices[deviceId].connected ||
                this.knownDevices[deviceId].reconnectTimeout ||
                this.knownDevices[deviceId].pollingTimeout)
        ) {
            this.disconnectDevice(deviceId);
            if (retry) {
                this.log.info(`${deviceId}: Device still connected for re-init - skip init now`);
                if (callback) {
                    setImmediate(() => void callback());
                }
                return;
            }
            this.knownDevices[deviceId].waitForDisconnect = true;
            const fields = preserveFields;
            return new Promise(resolve => {
                let done = false;
                const finish = (): void => {
                    if (!done) {
                        done = true;
                        void callback?.();
                        resolve();
                    }
                };
                this.setTimeout(() => {
                    this.knownDevices[deviceId].waitForDisconnect = false;
                    // if the re-init fails, the caller must not wait forever (e.g. the cloud sync)
                    this.initDevice(deviceId, productKey, data, fields, fromDiscovery, finish, true).catch(err => {
                        this.log.error(`${deviceId}: Cannot re-initialize device: ${(err as Error).message}`);
                        finish();
                    });
                }, 1000);
            });
        } else if (this.knownDevices[deviceId] && fromDiscovery) {
            // Make finally sure to end all timeouts
            this.disconnectDevice(deviceId);
        }

        data.productKey = productKey;
        let values: Dps | undefined;
        if (data.dps) {
            values = data.dps;
            delete data.dps;
        }
        // {"ip":"192.168.178.85","gwId":"34305060807d3a1d7178","active":2,"ability":0,"mode":0,"encrypt":true,"productKey":"8FAPq5h6gdV51Vcr","version":"3.1"}
        if (!data.schema) {
            const known = this.mapper.getSchema(productKey);
            this.log.debug(`${deviceId}: Use following Schema for ${productKey}: ${JSON.stringify(known)}`);
            if (known) {
                data.schema = known.schema;
                data.schemaExt = known.schemaExt;
            }
        }

        /*if (this.knownDevices[deviceId] && this.knownDevices[deviceId].device && data.localKey === this.knownDevices[deviceId].localKey) {
            this.log.debug(`${deviceId}: Device already connected and localKey did not changed`);
            if (callback) {
                callback();
            }
            return;
        }*/

        // deep copy of the data: later changes of `data` do not end up in knownDevices[deviceId].data
        this.knownDevices[deviceId] = extend<object, Partial<KnownDevice>, { data: TuyaDeviceData }>(
            true,
            {},
            this.knownDevices[deviceId] || {},
            {
                data: data,
            },
        ) as KnownDevice;
        this.knownDevices[deviceId].errorcount = 0;
        this.log.debug(
            `${deviceId}: Init device with data (after merge): ${stringifyRedacted(this.knownDevices[deviceId])}`,
        );

        if (!fromDiscovery) {
            const stateIp = await this.getStateAsync(`${deviceId}.ip`);
            if (stateIp?.val) {
                const ipVal = stateIp.val.toString().trim();
                if (IP_REGEX.test(ipVal) && ipVal !== data.ip) {
                    this.log.debug(`${deviceId}: IP changed from ${data.ip} to ${ipVal}`);
                    data.ip = ipVal;
                }
            }
        }

        if (!data.localKey) {
            data.localKey = this.knownDevices[deviceId].localKey || '';
        } else {
            this.knownDevices[deviceId].localKey = data.localKey;
        }
        if (!data.version) {
            data.version = this.knownDevices[deviceId].version || '';
        } else {
            this.knownDevices[deviceId].version = data.version;
        }
        if (data.ip) {
            this.knownDevices[deviceId].ip = data.ip;
        }
        if (!data.name) {
            data.name = this.knownDevices[deviceId].name || '';
        } else {
            this.knownDevices[deviceId].name = data.name;
        }
        if (data.meshId) {
            this.knownDevices[deviceId].meshId = data.meshId;
        }
        const meshId = this.knownDevices[deviceId].meshId;
        if (meshId) {
            if (data.cid !== undefined) {
                this.knownDevices[deviceId].cid = data.cid;
            } else if (data.otaInfo?.otaModuleMap && data.deviceTopo?.nodeId) {
                let gwType;
                if (data.otaInfo.otaModuleMap.zigbee) {
                    gwType = 'Zigbee';
                } else if (data.otaInfo.otaModuleMap.subpieces) {
                    gwType = 'Subpieces/Wifi';
                } else {
                    gwType = 'Unknown';
                }
                this.log.debug(
                    `${deviceId}: Initialize cid "${data.deviceTopo.nodeId}" for Sub-${gwType} device via parent ${meshId}`,
                );
                data.cid = data.deviceTopo.nodeId;
                this.knownDevices[deviceId].cid = data.cid;
            }
            const cid = this.knownDevices[deviceId].cid;
            if (cid) {
                this.nodeToDeviceMap[meshId] = this.nodeToDeviceMap[meshId] || {};
                this.nodeToDeviceMap[meshId][cid] = deviceId;
            }
        }

        if (data.useRefreshToGet && this.knownDevices[deviceId].useRefreshToGet === undefined) {
            this.knownDevices[deviceId].useRefreshToGet = data.useRefreshToGet;
        }

        if (data.schema && data.meshId) {
            if (data.otaInfo?.otaModuleMap?.infrared && this.appCloudApi) {
                try {
                    const infraredRecord = await this.appCloudApi.getInfraredRecord(
                        this.cloudDeviceGroups[deviceId],
                        deviceId,
                        data.meshId,
                        data.meshId,
                        '3',
                    );
                    if (!infraredRecord) {
                        throw new TypeError('No infrared record received');
                    }

                    const infraRedKeyData = await this.requireCloudApi().getInfraredKeydata(
                        this.cloudDeviceGroups[deviceId],
                        deviceId,
                        data.meshId,
                        infraredRecord.devTypeId,
                        infraredRecord.vender,
                        infraredRecord.remoteId,
                    );

                    data.infraRed = {
                        record: infraredRecord,
                        // as in JS: stored as it is, even if nothing was received
                        keyData: infraRedKeyData!,
                    };
                } catch (err) {
                    this.log.error(`${deviceId}: Error while getting IR codes: ${err.message}`);
                }
            }
        }

        this.log.debug(`${deviceId}: Create device objects if not exist`);
        objectHelper.setOrUpdateObject(
            deviceId,
            {
                type: 'device',
                common: {
                    name: this.knownDevices[deviceId].name || `Device ${deviceId}`,
                },
                native: data,
            },
            this.knownDevices[deviceId].name ? preserveFields : undefined,
        );
        if (!data.meshId) {
            objectHelper.setOrUpdateObject(
                `${deviceId}.online`,
                {
                    type: 'state',
                    common: {
                        name: 'Local connection status',
                        type: 'boolean',
                        role: 'indicator.reachable',
                        read: true,
                        write: false,
                    },
                },
                false,
            );
            objectHelper.setOrUpdateObject(
                `${deviceId}.ip`,
                {
                    type: 'state',
                    common: {
                        name: 'Device IP',
                        type: 'string',
                        role: 'info.ip',
                        read: true,
                        write: true,
                    },
                },
                data.ip,
                value => this.onIpChange(deviceId, value),
            );
        } else {
            objectHelper.setOrUpdateObject(
                `${deviceId}.meshParent`,
                {
                    type: 'state',
                    common: {
                        name: 'Mesh ID of parent device',
                        type: 'string',
                        role: 'info.address',
                        read: true,
                        write: false,
                    },
                },
                data.meshId,
            );
        }
        if (!data.meshId) {
            objectHelper.setOrUpdateObject(
                `${deviceId}.noLocalConnection`,
                {
                    type: 'state',
                    common: {
                        name: 'Do not connect locally to this device',
                        type: 'boolean',
                        role: 'switch.enable',
                        read: true,
                        write: true,
                        def: false,
                    },
                },
                value => {
                    this.knownDevices[deviceId].noLocalConnection = !!value;
                    this.log.info(
                        `${deviceId}: ${value ? 'Device will not be connected locally' : 'Trying to connect locally to the device'}`,
                    );
                    if (this.knownDevices[deviceId].noLocalConnection) {
                        this.disconnectDevice(deviceId);
                    } else {
                        if (this.knownDevices[deviceId].device) {
                            this.handleReconnect(deviceId, 500);
                        } else {
                            this.connectDevice(deviceId);
                        }
                    }
                    void this.setState(`${deviceId}.noLocalConnection`, !!value, true);
                },
            );
        }

        if (data.schema) {
            if (Array.isArray(data.schema)) {
                const dpCodes: Record<string, (typeof data.schema)[number]> = {};
                data.dpCodes = dpCodes;
                data.schema.forEach(def => {
                    dpCodes[def.code] = def;
                });
            }
            const objs = getObjectsForSchema(data.schema, data.schemaExt, data.dpName);
            this.log.debug(`${deviceId}: Objects ${JSON.stringify(objs)}`);
            this.knownDevices[deviceId].dpIdList = this.initDeviceObjects(deviceId, data, objs, values, preserveFields);
            this.knownDevices[deviceId].objectsInitialized = true;
        }

        objectHelper.processObjectQueue(async () => {
            await this.removeBitmapRangeFields(deviceId, data.schema);
            let noLocalConnectionState: ioBroker.State | null | undefined;
            try {
                noLocalConnectionState = await this.getStateAsync(`${deviceId}.noLocalConnection`);
            } catch (err) {
                // the device must be connected anyway, else the callback (counting of the initialized devices) is never called
                this.log.warn(`${deviceId}: Cannot read noLocalConnection: ${(err as Error).message}`);
            }
            this.knownDevices[deviceId].noLocalConnection = !!noLocalConnectionState?.val;
            this.log.info(
                `${deviceId}: ${this.knownDevices[deviceId].noLocalConnection ? 'Do not connect' : 'Connect'} locally to device`,
            );

            this.connectDevice(deviceId, callback);
        });
    }

    /** Handles a write to the `ip` state of a device */
    private onIpChange(deviceId: string, newValue: ioBroker.StateValue): void {
        const value = (newValue || '').toString().trim();
        if (!value || !IP_REGEX.test(value)) {
            this.log.warn(`${deviceId}: Invalid IP address set to ip state: ${value}`);
            return;
        }
        if (!this.knownDevices[deviceId] || this.knownDevices[deviceId].ip === value) {
            return;
        }
        if (this.knownDevices[deviceId].connected) {
            this.log.warn(
                `${deviceId}: Device is connected to ${this.knownDevices[deviceId].ip} but IP state is set to ${value}. Ignoring.`,
            );
            void this.setState(`${deviceId}.ip`, this.knownDevices[deviceId].ip ?? null, true);
            return;
        }
        const reconnect = !this.knownDevices[deviceId].noLocalConnection;
        if (reconnect) {
            // with the old IP: the stored UDP broadcast of the new IP is kept for its protocol version
            this.disconnectDevice(deviceId);
        }
        this.knownDevices[deviceId].ip = value;
        void this.extendObject(deviceId, {
            native: {
                ip: value,
            },
        });
        void this.setState(`${deviceId}.ip`, value, true);
        if (reconnect) {
            this.connectDevice(deviceId);
        }
    }

    /**
     * Reports a UDP port of the discovery to js-controller 8, which lists the used ports of the host.
     * Does nothing on older js-controller versions. Never rejects.
     */
    private async reportUsedUdpPort(port: number): Promise<void> {
        if (!this.supportsFeature('CONTROLLER_USED_RESOURCES')) {
            return;
        }
        try {
            await this.registerUsedResource('udpPort', { port, family: 4 });
        } catch (err) {
            this.log.warn(`Cannot report the used UDP port ${port} to js-controller: ${err.message}`);
        }
    }

    /**
     * Logs which instance holds a UDP port of the discovery that could not be bound, as far as js-controller 8
     * knows it. Does nothing on older js-controller versions. Never rejects.
     */
    private async logUdpPortHolder(port: number): Promise<void> {
        if (!this.supportsFeature('CONTROLLER_USED_RESOURCES')) {
            return;
        }
        try {
            const holders = await this.checkUsedResource('udpPort', { port, family: 4 });
            if (holders.length) {
                this.log.warn(`UDP port ${port} is used by ${holders.map(holder => holder.instance).join(', ')}`);
            }
        } catch (err) {
            this.log.debug(`Cannot check who uses the UDP port ${port}: ${err.message}`);
        }
    }

    private discoverLocalDevices(): void {
        const server = createSocket('udp4');
        this.server = server;
        server.on('listening', () => {
            //const address = server.address();
            this.log.info('Listen for local Tuya devices on port 6666');
            void this.reportUsedUdpPort(6666);
        });
        const normalParser = new MessageParser({ version: 3.1 });
        server.on('message', (message, remote) => {
            void (async (): Promise<void> => {
                this.log.debug(`Discovered device: ${remote.address}:${remote.port} - ${message.toString()}`);
                let data: Packet | undefined;
                try {
                    data = normalParser.parse(message)[0];
                } catch {
                    return;
                }
                const payload = getDevicePayload(data);
                if (!payload || data.commandByte !== CommandType.UDP) {
                    return;
                }
                const gwId = payload.gwId!;
                if (this.knownDevices[gwId]?.device && !this.knownDevices[gwId].reconnectTimeout) {
                    return;
                }
                await this.initDevice(gwId, payload.productKey, payload, ['name'], true);
            })();
        });
        server.on('error', err => {
            this.log.warn(`Can not Listen for UDP packages: ${err}`);
            if ('code' in err && err.code === 'EADDRINUSE') {
                void this.logUdpPortHolder(6666);
            }
        });
        server.bind(6666);

        const serverEncrypted = createSocket('udp4');
        this.serverEncrypted = serverEncrypted;

        serverEncrypted.on('listening', () => {
            //const address = server.address();
            this.log.info('Listen for encrypted local Tuya devices on port 6667');
            void this.reportUsedUdpPort(6667);
        });
        serverEncrypted.on('message', (message, remote) => {
            if (!this.discoveredEncryptedDevices[remote.address]) {
                this.log.debug(
                    `Discovered encrypted device and store for later usage: ${remote.address}:${remote.port} - ${message.toString('hex')}`,
                );
                this.discoveredEncryptedDevices[remote.address] = message;

                // try to auto init devices when known already by using proxy
                if (this.adapterInitDone) {
                    for (const deviceId of Object.keys(this.knownDevices)) {
                        // devices that were connected without a protocol version (IP from the cloud, no UDP yet)
                        // are checked too: the broadcast tells the version (#747, #761)
                        if (
                            !this.knownDevices[deviceId].localKey ||
                            (this.knownDevices[deviceId].device && this.knownDevices[deviceId].version)
                        ) {
                            continue;
                        }
                        this.checkDiscoveredEncryptedDevices(deviceId).catch(err =>
                            this.log.warn(`Error on auto init encrypted device: ${err.message}`),
                        );
                    }
                }
            }
        });
        serverEncrypted.on('error', err => {
            this.log.warn(`Can not Listen for Encrypted UDP packages: ${err}`);
            if ('code' in err && err.code === 'EADDRINUSE') {
                void this.logUdpPortHolder(6667);
            }
        });
        serverEncrypted.bind(6667);
    }

    /**
     * Decrypts an encrypted UDP broadcast, first with the default UDP key, then with the local key of the device.
     *
     * @param deviceId device whose local key and protocol version are used
     * @param message received broadcast
     * @returns the device data of the broadcast, `null` if it cannot be decrypted or is no device broadcast
     */
    private decodeEncryptedBroadcast(deviceId: string, message: Buffer): TuyaDeviceData | null {
        const version = this.knownDevices[deviceId].version || 3.3;
        let data: Packet | undefined;
        try {
            data = new MessageParser({ version, key: UDP_KEY }).parse(message)[0];
        } catch (err) {
            this.log.debug(`${deviceId}: Error on default decrypt try: ${err.message}`);
        }
        let payload = getDevicePayload(data);
        if (
            payload &&
            (data!.commandByte === CommandType.UDP ||
                data!.commandByte === CommandType.UDP_NEW ||
                data!.commandByte === CommandType.BOARDCAST_LPV34)
        ) {
            return payload;
        }
        this.log.debug(`${deviceId}: No relevant Data for default decrypt try: ${JSON.stringify(data)}`);

        try {
            data = new MessageParser({ version, key: this.knownDevices[deviceId].localKey }).parse(message)[0];
        } catch (err) {
            this.log.debug(`${deviceId}: Error on device decrypt try: ${err.message}`);
            return null;
        }
        payload = getDevicePayload(data);
        if (!payload || (data.commandByte !== CommandType.UDP && data.commandByte !== CommandType.UDP_NEW)) {
            this.log.debug(`${deviceId}: No relevant Data for device decrypt try: ${JSON.stringify(data)}`);
            return null;
        }
        return payload;
    }

    private async checkDiscoveredEncryptedDevices(
        deviceId: string,
        callback?: InitCallback,
    ): Promise<boolean | undefined> {
        const foundIps = Object.keys(this.discoveredEncryptedDevices);
        this.log.debug(
            `${deviceId}: Try to initialize encrypted device with received UDP messages (#IPs: ${foundIps.length}): version=${this.knownDevices[deviceId].version}, key=${this.knownDevices[deviceId].localKey ? 'set' : 'none'}`,
        );
        for (const ip of foundIps) {
            const message = this.discoveredEncryptedDevices[ip];
            if (message === true) {
                continue;
            }
            const payload = this.decodeEncryptedBroadcast(deviceId, message);
            if (payload?.gwId === deviceId) {
                this.discoveredEncryptedDevices[String(payload.ip)] = true;
                if (this.knownDevices[deviceId].device && !this.knownDevices[deviceId].version) {
                    // the device was connected with an unknown protocol version, which does not work for 3.2+
                    this.log.info(
                        `${deviceId}: Protocol version ${payload.version} found in UDP broadcast, connect again with it`,
                    );
                    this.disconnectDevice(deviceId);
                }
                await this.initDevice(payload.gwId, payload.productKey, payload, ['name'], true, callback);
                return true;
            }
        }
        this.log.debug(`${deviceId}: None of the discovered devices matches :-(`);
        void callback?.();
    }

    private async syncDevicesWithAppCloud(): Promise<void> {
        let adapterRestartPlanned = false;
        this.log.info('Try to sync devices from Cloud using stored cloud credentials');
        this.appCloudApi = await this.cloudLogin(
            this.config.cloudUsername,
            this.config.cloudPassword,
            this.config.region,
            this.config.appType,
            this.config.appDeviceId,
            this.config.appSessionId,
            this.config.appRegion,
            this.config.appEndpoint,
            (cloudApi, lastLoginResult) => {
                this.log.info('Cloud login successful. Adapter restarts in 5s');
                adapterRestartPlanned = true;
                if (
                    (!this.config.appDeviceId && cloudApi.deviceID) ||
                    (!this.config.appSessionId && cloudApi.sid) ||
                    (this.config.appSessionId && this.config.appSessionId !== cloudApi.sid)
                ) {
                    void this.extendForeignObject(`system.adapter.${this.namespace}`, {
                        native: {
                            appDeviceId: cloudApi.deviceID,
                            appSessionId: cloudApi.sid,
                            appRegion: cloudApi.region,
                            appEndpoint: cloudApi.endpoint,
                            appPhoneCode: lastLoginResult ? lastLoginResult.phoneCode : null,
                        },
                    });
                    this.log.info(
                        `Set data for ${this.namespace} to appDeviceId=${cloudApi.deviceID}. Restart adapter now!`,
                    );
                }
            },
        );
        if (this.appCloudApi) {
            if (adapterRestartPlanned) {
                return;
            }

            try {
                await this.receiveCloudDevices(this.appCloudApi);
            } catch (err) {
                this.log.error(`Error to receive cloud devices: ${err.message}`);
            }
            if (adapterRestartPlanned) {
                return;
            }
            this.log.debug('Initial cloud device sync done');

            if (this.cloudMqtt) {
                try {
                    this.cloudMqtt.stop();
                } catch (err) {
                    this.log.error(`Error while stopping Cloud MQTT: ${err.message}`);
                }
                this.cloudMqtt = null;
            }
            try {
                this.cloudMqtt = (await this.connectMqtt()) ?? null;
            } catch (err) {
                this.log.error(`Error to connect to Cloud MQTT: ${err.message}`);
            }
            if (this.cloudMqtt) {
                this.log.info(`Cloud MQTT connection established successfully.`);
            }

            if (this.config.cloudPollingWhenNotConnected) {
                this.log.debug('Initialize App CLoud Device Polling for unconnected devices ...');
                this.scheduleCloudPolling();
            }
        } else {
            this.log.warn('App cloud connection failed. No sync possible');
        }
    }

    private async initDone(): Promise<void> {
        this.log.info('Existing devices initialized');
        this.discoverLocalDevices();
        this.subscribeStates('*');
        this.discoveredEncryptedDevices = {}; // Clean discovered devices to reset auto-detection
        this.adapterInitDone = true;
        if (this.config.cloudUsername && this.config.cloudPassword) {
            await this.syncDevicesWithAppCloud();
            await this.initScenes();
            await this.initDeviceGroups();
        }

        // Cleanup loaded schemas because need a lot of ram, and simply do every 10 minutes if new devices were handled silently
        this.mapper.clearLoadedSchemas();
        this.schemaCleanupInterval = this.setInterval(() => this.mapper.clearLoadedSchemas(), 60 * 60 * 1000);
    }

    private onMessage(msg: ioBroker.Message): void {
        if (msg.command?.startsWith('dm:')) {
            // answered by the device manager (src/lib/deviceManager.ts)
            return;
        }
        this.log.debug(`Message: ${stringifyRedacted(msg)}`);
        switch (msg.command) {
            // commands of the admin dialog (admin/jsonConfig.json)
            case 'adminGetDeviceInfo':
                this.adminGetDeviceInfo(msg);
                break;
            case 'adminCloudSync':
                this.adminCloudSync(msg).catch(err => this.log.warn(`Error on cloudSync: ${err.message}`));
                break;
            case 'adminStartProxy':
                this.adminStartProxy(msg);
                break;
            case 'adminGetProxyResult':
                this.adminGetProxyResult(msg);
                break;
            case 'adminStopProxy':
                this.stopProxy();
                // no text: the check mark of the button says that it worked
                this.sendTo(msg.from, msg.command, {}, msg.callback);
                break;

            // commands of the old HTML admin dialog: the answers are kept unchanged
            case 'startProxy':
                this.startProxy(msg.message as StartProxyMessage, result =>
                    this.sendTo(msg.from, msg.command, { result, error: null }, msg.callback),
                );
                break;
            case 'cloudSync':
                this.cloudSync(msg).catch(err => this.log.warn(`Error on cloudSync: ${err.message}`));
                break;
            case 'stopProxy':
                this.stopProxy(msg);
                break;
            case 'getProxyResult':
                this.getProxyResult(msg);
                break;
            case 'getDeviceInfo':
                this.getDeviceInfo(msg);
                break;
        }
    }

    /** Text of the i18n files of the admin dialog, falls back to English */
    private translate(key: string, lang: ioBroker.Languages | undefined): string {
        const language: ioBroker.Languages = lang || 'en';
        if (!this.translations[language]) {
            try {
                this.translations[language] = JSON.parse(
                    readFileSync(join(__dirname, '..', 'admin', 'i18n', `${language}.json`), 'utf8'),
                );
            } catch {
                this.translations[language] = {};
            }
        }
        const text = this.translations[language]![key];
        if (text) {
            return text;
        }
        return language === 'en' ? key : this.translate(key, 'en');
    }

    private adminGetDeviceInfo(msg: ioBroker.Message): void {
        const info = this.collectDeviceInfo();
        const lang = (msg.message as AdminLanguageMessage | null)?.lang;
        const text = sprintf(
            this.translate('StatusInfo', lang),
            info.devices,
            info.devicesConnected,
            info.devicesWithSchema,
            info.devicesWithLocalKey,
        );
        this.sendTo(msg.from, msg.command, { text, style: { fontWeight: 'bold' } }, msg.callback);
    }

    /**
     * Cloud sync of the admin dialog. The ws connection of admin answers by itself after 30 seconds,
     * so a sync that takes longer is reported as running in the background.
     */
    private async adminCloudSync(msg: ioBroker.Message): Promise<void> {
        const message = (msg.message || {}) as AdminCloudSyncMessage;
        // the credentials are only stored if "storeCloudCredentials" is checked, else they are in the not stored fields
        const credentials: CloudSyncMessage = {
            cloudUsername: (message.storeCloudCredentials ? message.cloudUsername : message._cloudUsername) || '',
            cloudPassword: (message.storeCloudCredentials ? message.cloudPassword : message._cloudPassword) || '',
            region: message.region || this.config.region,
            appType: message.appType || this.config.appType,
        };
        let answered = false;
        const answer = (response: Record<string, unknown>): void => {
            if (!answered) {
                answered = true;
                this.sendTo(msg.from, msg.command, response, msg.callback);
            }
        };
        const timer = this.setTimeout(() => answer({ result: 'cloudSyncRunning' }), 25000);
        await this.cloudSync(
            { ...msg, message: credentials },
            {
                onResult: result => answer({ result: 'cloudSyncDone', args: [result.deviceCount, result.schemaCount] }),
                onError: error => answer({ error: 'cloudSyncError', args: [error] }),
            },
        );
        this.clearTimeout(timer);
    }

    /** Starts the proxy and answers with the QR code of the certificate (as data URL) for the image in the admin */
    private adminStartProxy(msg: ioBroker.Message): void {
        const message = (msg.message || {}) as Partial<StartProxyMessage>;
        this.proxyResult = null;
        this.proxyResultCallback = result => {
            this.proxyResult = result;
        };
        this.startProxy(
            {
                proxyPort: message.proxyPort ?? this.config.proxyPort,
                proxyWebPort: message.proxyWebPort ?? this.config.proxyWebPort,
            },
            result => {
                const qrcode =
                    'qrcodeCert' in result && result.qrcodeCert.startsWith('data:')
                        ? result.qrcodeCert
                        : this.proxyCertificate?.qrcodeCert || '';
                this.sendTo(msg.from, msg.command, qrcode, msg.callback);
            },
        );
    }

    /** Answers at once with the result of the proxy synchronization, if there is one */
    private adminGetProxyResult(msg: ioBroker.Message): void {
        // a result caught just before the proxy stopped by itself is still reported
        if (!this.proxyResult) {
            this.sendTo(
                msg.from,
                msg.command,
                { error: this.proxyServer ? 'proxyNoResult' : 'proxyNotRunning' },
                msg.callback,
            );
        } else {
            const result = this.proxyResult;
            this.proxyResult = null;
            this.sendTo(
                msg.from,
                msg.command,
                { result: 'proxyDone', args: [result.deviceCount, result.schemaCount] },
                msg.callback,
            );
            // as the old admin dialog: the proxy is stopped 10 seconds after the result was shown
            this.setProxyStopTimer(() => this.stopProxy(), 10000);
        }
    }

    /**
     * Synchronizes the devices with the credentials entered in the admin dialog.
     * Without `respond`, the answers are in the format of the old HTML admin dialog.
     */
    private async cloudSync(
        msg: ioBroker.Message,
        respond?: { onResult: (result: SyncResult) => void; onError: (error: string) => void },
    ): Promise<void> {
        const onError =
            respond?.onError ?? ((error: string): void => this.sendTo(msg.from, msg.command, { error }, msg.callback));
        this.log.info('Try to sync devices from Cloud using cloud credentials from Admin');
        const message = msg.message as CloudSyncMessage;
        try {
            const cloudSyncApi = await this.cloudLogin(
                message.cloudUsername,
                message.cloudPassword,
                message.region,
                message.appType,
            );
            if (cloudSyncApi) {
                const onResult =
                    respond?.onResult ??
                    ((result: SyncResult): void =>
                        this.sendTo(msg.from, msg.command, { result, error: null }, msg.callback));
                await this.receiveCloudDevices(cloudSyncApi, false, onResult);
            } else {
                onError('Login failed');
            }
        } catch (err) {
            onError(`Failed getting cloud Devices: ${err.message}`);
        }
    }

    /** Stops the proxy and the web server for the certificate */
    private shutdownProxyServers(): void {
        if (this.proxyServer) {
            this.proxyServer.close();
            this.staticServer?.close();
            this.proxyServer = null;
            this.staticServer = null;
            this.proxyCertificate = null;
            // nobody waits for the result of a stopped proxy anymore
            this.proxyResultCallback = null;
        }
    }

    /**
     * Starts the SSL proxy and the web server that offers its certificate.
     */
    private startProxy(message: StartProxyMessage, respond: (result: ProxyStartResult) => void): void {
        const ifaces = networkInterfaces();
        let ownIp: string | undefined;
        for (const eth in ifaces) {
            const iface = ifaces[eth];
            if (!iface) {
                continue;
            }
            for (let num = 0; num < iface.length; num++) {
                // older Node versions reported the family as number
                const family = iface[num].family as string | number;
                if (
                    family !== 'IPv6' &&
                    family !== 6 &&
                    iface[num].address !== '127.0.0.1' &&
                    iface[num].address !== '0.0.0.0'
                ) {
                    ownIp = iface[num].address;
                    this.log.debug(`Use first network interface (${ownIp})`);
                    break;
                }
            }
            if (ownIp) {
                break;
            }
        }

        if (!this.proxyServer) {
            let proxyPort = parseInt(String(message.proxyPort), 10);
            if (isNaN(proxyPort) || proxyPort < 1024 || proxyPort > 65535) {
                this.log.warn('Invalid port set for Proxy. Reset to 8888');
                proxyPort = 8888;
            }
            let proxyWebPort = parseInt(String(message.proxyWebPort), 10);
            if (isNaN(proxyWebPort) || proxyWebPort < 1024 || proxyWebPort > 65535) {
                this.log.warn('Invalid port set for Proxy web port. Reset to 8889');
                proxyWebPort = 8889;
            }

            const configPath = join(utils.getAbsoluteDefaultDataDir(), this.namespace.replace('.', '_'));
            const certPath = join(configPath, 'certs/ca.pm');
            const checkerFilePath = join(configPath, 'checker');
            if (existsSync(configPath)) {
                try {
                    const certStat = statSync(certPath);
                    if (
                        (certStat && Date.now() - certStat.ctimeMs > 90 * 24 * 60 * 60 * 1000) ||
                        !existsSync(checkerFilePath)
                    ) {
                        // > 90d
                        rmSync(configPath, { recursive: true, force: true });
                        mkdirSync(configPath);
                        writeFileSync(checkerFilePath, '1');
                        this.log.info(`Proxy certificates recreated. You need to load the new certificate!`);
                    }
                } catch (err) {
                    this.log.info(`Could not check/recreate proxy certificates: ${err.message}`);
                }
            } else {
                mkdirSync(configPath);
                writeFileSync(checkerFilePath, '1');
            }

            // loaded on demand, because the proxy is rarely used
            this.mitm ??= require('http-mitm-proxy') as typeof MitmProxyModule;
            const proxyServer = new this.mitm.Proxy();
            this.proxyServer = proxyServer;

            proxyServer.onRequest((ctx, callback) => {
                ctx.onResponse((ctx, callback) => {
                    ctx.proxyToServerRequest!.socket!.once('close', () => {
                        ctx.clientToProxyRequest.socket.destroy();
                    });
                    return callback();
                });

                if (ctx.clientToProxyRequest.headers?.host?.includes('tuya')) {
                    const chunks: Buffer[] = [];
                    ctx.onResponseData((ctx, chunk, callback) => {
                        chunks.push(chunk);
                        return callback(null, chunk);
                    });
                    ctx.onResponseEnd((ctx, callback) => {
                        const body = Buffer.concat(chunks).toString('utf-8');

                        if (body.includes('tuya.m.my.group.device.list')) {
                            let response: ProxyResponse | undefined;
                            try {
                                response = JSON.parse(body);
                            } catch (err) {
                                // the body contains the local keys
                                this.log.debug(`SSL-Proxy: error checking response: ${err.message}`);
                            }
                            this.catchProxyInfo(response, result => this.onProxyResult(result)).catch(err =>
                                this.log.warn(`Error on catchProxyInfo: ${err.message}`),
                            );
                        } else if (body.startsWith('{') && body.includes('"result":')) {
                            let response: ProxyResponse | null;
                            try {
                                response = JSON.parse(body);
                            } catch {
                                response = null;
                            }
                            if (response?.result && typeof response.result === 'string') {
                                this.log.warn(
                                    'It seems that you use an unsupported App version of Tuya App! Please see Admin Infos and GitHub Readme for details!',
                                );
                            }
                        }
                        return callback();
                    });
                }

                return callback();
            });

            proxyServer.onError((_ctx, err) => {
                this.log.warn(`SSL-Proxy ERROR: ${err}`);
                this.log.warn(`${err?.stack}`);
            });

            proxyServer.listen(
                {
                    port: proxyPort,
                    sslCaDir: configPath,
                    keepAlive: true,
                },
                () => {
                    // Create server for downloading certificate
                    const serve = serveStatic(join(configPath, 'certs'), {});

                    // Create server
                    const staticServer = createServer((req, res) => {
                        serve(req, res, finalhandler(req, res));
                    });
                    this.staticServer = staticServer;

                    staticServer.on('error', err => {
                        this.log.warn(`SSL-Proxy could not be started: ${err}`);
                        this.log.warn(`${err.stack}`);
                    });

                    // Listen
                    staticServer.listen(proxyWebPort, () => {
                        this.log.info('SSL-Proxy ready to receive requests');
                        let QRCode: typeof QRCodeModule | null;
                        try {
                            QRCode = require('qrcode');
                        } catch {
                            QRCode = null;
                        }
                        if (QRCode) {
                            const certUrl = `http://${ownIp}:${proxyWebPort}/ca.pem`;
                            QRCode.toDataURL(certUrl)
                                .then(url => {
                                    this.proxyCertificate = { certUrl, qrcodeCert: url };
                                    respond({
                                        qrcodeCert: url,
                                        certUrl,
                                    });
                                    this.setProxyStopTimer(() => this.shutdownProxyServers(), 600000);
                                })
                                .catch(err => {
                                    this.log.error(`Cannot create the QR code of the certificate: ${err.message}`);
                                    this.proxyCertificate = { certUrl, qrcodeCert: '' };
                                    respond({ qrcodeCert: 'Not existing', certUrl });
                                    this.setProxyStopTimer(() => this.shutdownProxyServers(), 600000);
                                });
                        } else {
                            respond({
                                qrcodeCert: 'Not existing',
                            });
                            this.setProxyStopTimer(() => this.shutdownProxyServers(), 600000);
                        }
                    });
                },
            );
        } else {
            this.setProxyStopTimer(() => this.shutdownProxyServers(), 300000);
            respond({
                success: true,
            });
        }
    }

    /** One stop timer for the proxy: a new one replaces the old one, so no old timer stops a newer proxy */
    private setProxyStopTimer(stop: () => void, delay: number): void {
        if (this.proxyStopTimeout) {
            this.clearTimeout(this.proxyStopTimeout);
        }
        this.proxyStopTimeout = this.setTimeout(() => {
            this.proxyStopTimeout = null;
            stop();
        }, delay);
    }

    private stopProxy(msg?: ioBroker.Message): void {
        // else the auto stop timer of this proxy would stop the next started proxy too early
        if (this.proxyStopTimeout) {
            this.clearTimeout(this.proxyStopTimeout);
            this.proxyStopTimeout = null;
        }
        if (this.proxyServer) {
            try {
                this.proxyServer.close();
            } catch {
                // ignore
            }
            this.proxyServer = null;
            try {
                this.staticServer?.close();
            } catch {
                // ignore
            }
            this.staticServer = null;
            this.proxyCertificate = null;
            // nobody waits for the result of a stopped proxy anymore
            this.proxyResultCallback = null;
        }
        if (msg) {
            this.sendTo(
                msg.from,
                msg.command,
                {
                    result: true,
                    error: null,
                },
                msg.callback,
            );
        }
    }

    /** Hands the result of the proxy sync to the waiting admin request, once */
    private onProxyResult(result: SyncResult): void {
        const callback = this.proxyResultCallback;
        this.proxyResultCallback = null;
        callback?.(result);
    }

    /**
     * Creates/updates the devices and schemas of a device list of the Tuya app API
     *
     * @param data response of the app API, seen by the proxy or built by `receiveCloudDevices()`
     * @param onResult receives the number of devices and schemas
     */
    private async catchProxyInfo(
        data: ProxyResponse | undefined,
        onResult?: (result: SyncResult) => void,
    ): Promise<void> {
        if (!data?.result || !Array.isArray(data.result)) {
            return;
        }

        let devices: TuyaDeviceData[] | undefined = [];
        let deviceInfos: CloudSchemaInfo[] | undefined = [];

        this.log.debug(`Process found devices: ${stringifyRedacted(data.result)}`);
        (data.result as { a?: string; result?: unknown }[]).forEach(obj => {
            if (obj.a === 'tuya.m.my.group.device.list') {
                devices = obj.result as TuyaDeviceData[] | undefined;
            } else if (obj.a === 'tuya.m.device.ref.info.my.list') {
                deviceInfos = obj.result as CloudSchemaInfo[] | undefined;
            }
        });

        if (deviceInfos?.length) {
            this.log.debug(`Found ${deviceInfos.length} device schema information`);
            deviceInfos.forEach(deviceInfo => {
                if (this.mapper.addSchema(deviceInfo.id, deviceInfo.schemaInfo)) {
                    if (!this.sentry) {
                        this.log.info(
                            `New Schema added for product type ${deviceInfo.id}. Please send next line from logfile on disk to developer! Or consider activating Sentry for automatic reporting.`,
                        );
                        this.log.info(JSON.stringify(deviceInfo.schemaInfo));
                    } else {
                        const sentry = this.sentry;
                        sentry.withScope(scope => {
                            scope.setLevel('info');
                            scope.setExtra('schema', `"${deviceInfo.id}": ${JSON.stringify(deviceInfo.schemaInfo)}`);
                            sentry.captureMessage(`Schema ${deviceInfo.id}`, 'info');
                        });
                    }
                }
            });
        } else {
            deviceInfos = [];
        }

        if (devices?.length) {
            this.log.debug(`Found ${devices.length} devices`);
            for (const device of devices) {
                delete device.ip;
                device.schema = false;
                try {
                    await this.initDevice(device.devId!, device.productId, device);
                } catch (err) {
                    // before, one broken device stopped the sync of all following devices
                    this.log.error(`${device.devId}: Cannot initialize device: ${(err as Error).message}`);
                }
                /*
                {
                    "devId": "34305060807d3a1d7832",
                    "dpMaxTime": 1540200260064,
                    "virtual": false,
                    "productId": "8FAPq5h6gdV51Vcr",
                    "dps": {
                        "1": false,
                        "2": 0,
                        "3": 1,
                        "4": 0,
                        "5": 0,
                        "6": 2399
                    },
                    "activeTime": 1539967915,
                    "ip": "91.89.163.25",
                    "lon": "8.345706",
                    "moduleMap": {
                        "wifi": {
                            "upgradeStatus": 0,
                            "bv": "5.27",
                            "cdv": "1.0.0",
                            "pv": "2.1",
                            "verSw": "1.0.1",
                            "isOnline": true,
                            "id": 2952706,
                            "cadv": ""
                        },
                        "mcu": {
                            "upgradeStatus": 0,
                            "cdv": "",
                            "verSw": "1.0.1",
                            "isOnline": true,
                            "id": 2952707,
                            "cadv": ""
                        }
                    },
                    "uuid": "34305060807d3a1d7832",
                    "name": "Steckdose 1",
                    "timezoneId": "Europe/Berlin",
                    "iconUrl": "https://images.tuyaus.com/smart/icon/1521522457nf46uh6z3tk3jag1m6bfq1tt9_0.jpg",
                    "lat": "49.035754",
                    "runtimeEnv": "prod",
                    "localKey": "03c5e7d3b8c97ec0"
                }
                */
            }
        } else {
            devices = [];
        }
        if (onResult) {
            this.log.debug('Send sync result to admin');
            onResult({
                schemaCount: deviceInfos.length,
                deviceCount: devices.length,
            });
        }
    }

    private getProxyResult(msg: ioBroker.Message): void {
        this.proxyResultCallback = result => this.sendTo(msg.from, msg.command, { result, error: null }, msg.callback);

        // To simulate a successful response ...
        /*
        this.onProxyResult({ schemaCount: 1, deviceCount: 2 });
        */
    }

    private collectDeviceInfo(): DeviceInfo {
        let devices = 0;
        let devicesConnected = 0;
        let devicesWithSchema = 0;
        let devicesWithLocalKey = 0;

        for (const deviceId in this.knownDevices) {
            if (!Object.prototype.hasOwnProperty.call(this.knownDevices, deviceId)) {
                continue;
            }

            devices++;
            if (this.knownDevices[deviceId].device) {
                devicesConnected++;
            }
            if (this.knownDevices[deviceId].localKey) {
                devicesWithLocalKey++;
            }
            if (this.knownDevices[deviceId].data.schema) {
                devicesWithSchema++;
            }
        }
        return {
            devices,
            devicesConnected,
            devicesWithLocalKey,
            devicesWithSchema,
        };
    }

    private getDeviceInfo(msg: ioBroker.Message): void {
        this.sendTo(
            msg.from,
            msg.command,
            {
                result: this.collectDeviceInfo(),
                error: null,
            },
            msg.callback,
        );
    }

    // ---------------------------------------------------------------------------------------------
    // Used by the device manager (src/lib/deviceManager.ts)

    public getDeviceConnectionInfo(deviceId: string): DeviceConnectionInfo | null {
        const known = this.knownDevices[deviceId];
        if (!known) {
            return null;
        }
        return {
            connected: !!known.connected,
            noLocalConnection: !!known.noLocalConnection,
            ip: known.ip || '',
            version: known.version || '',
            hasLocalKey: !!known.localKey,
            meshId: known.meshId || '',
        };
    }

    public hasAppCloud(): boolean {
        return !!this.appCloudApi;
    }

    public hasCloudCredentials(): boolean {
        return !!(this.config.cloudUsername && this.config.cloudPassword);
    }

    public reconnectDevice(deviceId: string): boolean {
        const known = this.knownDevices[deviceId];
        if (!known || known.meshId || known.noLocalConnection) {
            return false;
        }
        if (known.localKey && known.localKey.length !== LOCAL_KEY_LENGTH) {
            throw new Error(`The local key must be ${LOCAL_KEY_LENGTH} characters long`);
        }
        this.log.info(`${deviceId}: Connect again (device manager)`);
        if (known.retryTimeout) {
            this.clearTimeout(known.retryTimeout);
            known.retryTimeout = null;
        }
        known.connectRetries = 0;
        if (known.device && !known.connected) {
            // a connection attempt may be running: tuyapi returns it instead of starting a second one
            known.errorcount = 0;
            this.handleReconnect(deviceId, 500);
        } else {
            // tuyapi reports the disconnect synchronously, so the new device gets no events of the old one
            this.disconnectDevice(deviceId);
            known.errorcount = 0;
            this.connectDevice(deviceId);
        }
        return true;
    }

    public readDeviceValues(deviceId: string): 'local' | 'cloud' | null {
        const known = this.knownDevices[deviceId];
        if (!known?.dpIdList?.length) {
            return null;
        }
        const physicalId = known.meshId || deviceId;
        const physical = this.knownDevices[physicalId];
        const locally = !!(physical?.device && physical.connected && !physical.noLocalConnection);
        if (locally) {
            // a sub device is polled with its gateway, as after a write
            this.pollDevice(physicalId, 500);
            if (physicalId === deviceId) {
                return 'local';
            }
        }
        if (this.appCloudApi) {
            this.scheduleCloudGroupValueUpdate(this.cloudDeviceGroups[deviceId], 500, true);
            return 'cloud';
        }
        return locally ? 'local' : null;
    }

    public async setDeviceConnection(deviceId: string, settings: DeviceConnectionSettings): Promise<void> {
        const known = this.knownDevices[deviceId];
        if (!known || known.meshId) {
            throw new Error(`${deviceId} has no own connection`);
        }
        if (settings.ip && !IP_REGEX.test(settings.ip)) {
            throw new Error(`Invalid IP address: ${settings.ip}`);
        }
        if (settings.localKey && settings.localKey.length !== LOCAL_KEY_LENGTH) {
            throw new Error(`The local key must be ${LOCAL_KEY_LENGTH} characters long`);
        }
        const localKey = settings.localKey || known.localKey || '';
        const keyChanged = localKey !== (known.localKey || '');
        if (settings.ip === (known.ip || '') && settings.version === (known.version || '') && !keyChanged) {
            return;
        }
        this.log.info(
            `${deviceId}: Connection settings changed (device manager): IP=${settings.ip || '-'}, Version=${settings.version || 'auto'}${keyChanged ? ', new local key' : ''}`,
        );
        known.ip = settings.ip || undefined;
        known.version = settings.version || undefined;
        known.localKey = localKey || undefined;
        known.data.ip = settings.ip;
        known.data.version = settings.version;
        known.data.localKey = localKey;
        await this.extendObjectAsync(deviceId, {
            native: { ip: settings.ip, version: settings.version, localKey },
        });
        // initDevice() prefers the IP of the state
        await this.setStateAsync(`${deviceId}.ip`, settings.ip, true);
        if (!known.noLocalConnection) {
            this.disconnectDevice(deviceId);
            known.errorcount = 0;
            known.connectRetries = 0;
            this.connectDevice(deviceId);
        }
    }

    /** Deletes the device and, for a gateway, its sub devices: they have no connection without it */
    public async removeDevice(deviceId: string): Promise<void> {
        const subDeviceIds = new Set(
            Object.keys(this.knownDevices).filter(id => this.knownDevices[id].meshId === deviceId),
        );
        // also sub devices whose initialization failed and that are not in knownDevices
        for (const obj of await this.getDevicesAsync()) {
            if (obj.native?.meshId === deviceId) {
                subDeviceIds.add(obj._id.substring(this.namespace.length + 1));
            }
        }
        subDeviceIds.delete(deviceId);
        for (const subDeviceId of subDeviceIds) {
            await this.removeSingleDevice(subDeviceId);
        }
        await this.removeSingleDevice(deviceId);
    }

    private async removeSingleDevice(deviceId: string): Promise<void> {
        const known = this.knownDevices[deviceId];
        if (known) {
            this.log.info(`${deviceId}: Device deleted (device manager)`);
            // The entry stays: the events of the tuyapi device (e.g. of a running connection attempt) still use it.
            // A device with a local connection is created again by its next UDP broadcast, sub devices by a cloud sync.
            known.noLocalConnection = true;
            known.dpIdList = [];
            this.disconnectDevice(deviceId);
            if (known.ip) {
                delete this.discoveredEncryptedDevices[known.ip];
            }
            known.localKey = '';
            known.version = '';
            known.ip = '';
            if (known.data) {
                known.data.localKey = '';
                known.data.version = '';
                known.data.ip = '';
            }
            if (known.meshId && known.cid && this.nodeToDeviceMap[known.meshId]) {
                delete this.nodeToDeviceMap[known.meshId][known.cid];
            }
            delete this.cloudDeviceGroups[deviceId];
        }
        await this.delObjectAsync(deviceId, { recursive: true });
        // else objectHelper thinks that the objects still exist when the device is created again
        for (const id of Object.keys(objectHelper.adapterObjects)) {
            if (id === deviceId || id.startsWith(`${deviceId}.`)) {
                delete objectHelper.adapterObjects[id];
            }
        }
    }

    public async syncWithAppCloud(): Promise<SyncResult> {
        if (!this.appCloudApi) {
            throw new Error('Not logged in at the app cloud');
        }
        this.log.info('Sync devices with the app cloud (device manager)');
        let result: SyncResult = { deviceCount: 0, schemaCount: 0 };
        await this.receiveCloudDevices(this.appCloudApi, false, syncResult => {
            result = syncResult;
        });
        return result;
    }

    private async cloudLogin(
        username: string,
        password: string,
        region: string,
        appType: string,
        appDeviceId?: string | null,
        appSessionId?: string | null,
        appRegion?: string | null,
        appEndpoint?: string | null,
        loginCallback?: LoginCallback,
    ): Promise<AppCloud | null> {
        // loaded on demand, because most installations do not use the cloud
        const { AppCloud } = require('./lib/appcloud') as typeof AppCloudModule;

        let cloudInstance: AppCloud;
        try {
            cloudInstance = new AppCloud(
                username,
                password,
                region,
                appType,
                appDeviceId,
                appSessionId,
                appRegion,
                appEndpoint,
                loginCallback,
            );
        } catch (err) {
            this.log.error(`Error creating cloud API: ${err.message}`);
            return null;
        }
        if (appSessionId) {
            try {
                this.log.debug('Try to reuse the existing session');
                await cloudInstance.getLocationList();
                if (appSessionId !== cloudInstance.cloudApi.sid) {
                    this.log.debug('Session id changed');
                } else {
                    this.log.debug(`Session id is still valid`);
                }
                return cloudInstance;
            } catch (err) {
                this.log.error(`Error reusing existing session id: ${err.message}`);
                this.log.debug('Session id is not valid anymore. Try to login again');
            }
        }

        try {
            await cloudInstance.login();
            this.log.debug(`Cloud login for Device-ID ${cloudInstance.cloudApi.deviceID}`);

            return cloudInstance;
        } catch (err) {
            this.log.error(`Cloud login failed: ${err.message}`);
            this.log.error('Please check your cloud credentials in the adapter configuration!');
            return null;
        }
    }

    /** Copies the datapoint information of a device from the cloud into the fields that initDevice() expects */
    private prepareCloudDevices(devices: TuyaDeviceData[], groupId: number | string): void {
        devices.forEach(device => {
            if (device.dataPointInfo) {
                if (device.dataPointInfo.dps) {
                    device.dps = device.dataPointInfo.dps;
                }
                if (device.dataPointInfo.dpName) {
                    device.dpName = device.dataPointInfo.dpName;
                }
            }
            if (device.communication?.communicationNode && device.communication.communicationNode !== device.devId) {
                device.meshId = device.communication.communicationNode;
            }
            device.groudId = groupId;
        });
    }

    /**
     * Fetches the devices and schemas of all locations from the app cloud
     *
     * @param cloudApiInstance logged in cloud API
     * @param onlyNew only devices that are not known yet get a cloud group
     * @param onResult receives the number of devices and schemas (admin sync)
     */
    private async receiveCloudDevices(
        cloudApiInstance: AppCloud,
        onlyNew?: boolean,
        onResult?: (result: SyncResult) => void,
    ): Promise<void> {
        const groups = await cloudApiInstance.getLocationList();
        cloudApiInstance.groups = groups;
        let deviceList: TuyaDeviceData[] = [];
        let deviceListInfo: CloudSchemaInfo[] = [];
        for (const group of requireList<CloudLocation>(groups, 'locations')) {
            try {
                const resultDevices = requireList(await cloudApiInstance.getGroupDevices(group.groupId), 'devices');
                this.prepareCloudDevices(resultDevices, group.groupId);
                deviceList = [...deviceList, ...resultDevices];
                for (const device of resultDevices) {
                    if (onlyNew && this.knownDevices[device.devId!]) {
                        continue;
                    }
                    this.cloudDeviceGroups[device.devId!] = group.groupId;
                }
            } catch (err) {
                this.log.warn(`Error fetching device list for group ${group.groupId}: ${err}`);
            }
            try {
                const resultInfo = requireList(await cloudApiInstance.getGroupSchemas(group.groupId), 'schemas');
                deviceListInfo = [...deviceListInfo, ...resultInfo];
            } catch (err) {
                this.log.error(`Error fetching device info for group ${group.groupId}: ${err}`);
            }
        }

        await this.catchProxyInfo(
            {
                result: [
                    {
                        a: 'tuya.m.my.group.device.list',
                        success: true,
                        v: '1.0',
                        status: 'ok',
                        result: deviceList,
                    },
                    {
                        a: 'tuya.m.device.ref.info.my.list',
                        success: true,
                        v: '2.0',
                        status: 'ok',
                        result: deviceListInfo,
                    },
                ],
            },
            onResult,
        );
    }

    /**
     * Updates the values of one cloud group (location) once, e.g. shortly after a value was set via the cloud.
     * This never starts the regular cloud polling.
     *
     * @param groupId the group, `undefined` if the group of the device is not known: then all groups with not connected devices are updated
     * @param delay delay in ms
     * @param ignoreMqtt update even if MQTT messages arrive (they do not contain the values of all devices)
     */
    private scheduleCloudGroupValueUpdate(
        groupId: number | string | undefined,
        delay: number,
        ignoreMqtt = false,
    ): void {
        if (!this.appCloudApi) {
            // without cloud there is nothing to update
            return;
        }
        const key = String(groupId);
        const pending = this.cloudGroupPollingTimeouts[key];
        if (pending) {
            this.clearTimeout(pending.timeout);
        }
        // the replaced update may have been one that must not be skipped because of MQTT
        const ignoreMqttForUpdate = ignoreMqtt || !!pending?.ignoreMqtt;
        this.cloudGroupPollingTimeouts[key] = {
            ignoreMqtt: ignoreMqttForUpdate,
            timeout: this.setTimeout(() => {
                this.cloudGroupPollingTimeouts[key] = null;
                void this.updateValuesFromCloud({ groupId, onDemand: true, ignoreMqtt: ignoreMqttForUpdate });
            }, delay),
        };
    }

    /** Schedules the next regular cloud polling. There is only one regular polling chain at a time */
    private scheduleCloudPolling(): void {
        if (this.cloudPollingTimeout) {
            this.clearTimeout(this.cloudPollingTimeout);
        }
        this.cloudPollingTimeout = this.setTimeout(() => {
            this.cloudPollingTimeout = null;
            void this.updateValuesFromCloud();
        }, this.config.cloudPollingInterval * 1000);
    }

    /** Called when the regular cloud polling ends for good: `info.connection` must not show it anymore */
    private stopCloudPolling(): void {
        if (this.cloudPollingTimeout) {
            this.clearTimeout(this.cloudPollingTimeout);
            this.cloudPollingTimeout = null;
        }
        this.setConnected(this.connectedCount > 0);
    }

    /**
     * Polls the devices that are not connected locally via the cloud
     *
     * @param options what to poll
     * @param options.groupId only this group, else all groups with not connected devices
     * @param options.onDemand a single update (see `scheduleCloudGroupValueUpdate()`): no error counting and no rescheduling
     * @param options.retry run after a relogin: the polling is disabled if it fails again
     * @param options.ignoreMqtt poll even if MQTT messages arrive
     */
    private async updateValuesFromCloud(
        options: { groupId?: number | string; onDemand?: boolean; retry?: boolean; ignoreMqtt?: boolean } = {},
    ): Promise<void> {
        const { groupId, onDemand = false, retry = false, ignoreMqtt = false } = options;
        if (this.cloudMqtt && !ignoreMqtt) {
            const differenceSinceLastMqttMessage = Date.now() - this.lastMqttMessage;
            if (differenceSinceLastMqttMessage <= this.config.cloudPollingInterval * 1000) {
                if (!onDemand) {
                    this.scheduleCloudPolling();
                }
                return;
            } else if (differenceSinceLastMqttMessage < 24 * 60 * 60 * 1000) {
                this.log.debug(
                    `Use app cloud polling because last MQTT update was ${Math.floor(differenceSinceLastMqttMessage / (1000 * 60))} mins ago.`,
                );
            } else {
                this.log.info(
                    `Use app cloud polling because last MQTT update was ${Math.floor(differenceSinceLastMqttMessage / (1000 * 60 * 60))} hours ago. Please check your Tuya IoT Cloud status that no service is expired.`,
                );
            }
        }
        const groups: (number | string)[] = [];
        if (groupId === undefined) {
            Object.keys(this.cloudDeviceGroups).forEach(devId => {
                if (
                    this.knownDevices[devId] &&
                    !this.knownDevices[devId].connected &&
                    this.knownDevices[devId].objectsInitialized
                ) {
                    const groupId = this.cloudDeviceGroups[devId];
                    if (!groups.includes(groupId)) {
                        groups.push(groupId);
                    }
                }
            });
        } else {
            groups.push(groupId);
        }
        if (groups.length === 0) {
            this.log.debug('No devices to update from cloud');
            if (!onDemand) {
                this.scheduleCloudPolling();
            }
            return;
        }
        let deviceList: TuyaDeviceData[] = [];
        let errorsThisRun = 0;
        for (const groupId of groups) {
            try {
                const resultDevices = requireList(await this.requireCloudApi().getGroupDevices(groupId), 'devices');
                this.prepareCloudDevices(resultDevices, groupId);
                deviceList = [...deviceList, ...resultDevices];
            } catch (err) {
                this.log.warn(`Error fetching device list for group ${groupId}: ${err}`);
                errorsThisRun++;
            }
        }
        this.log.debug(`Received ${deviceList.length} devices from cloud: ${stringifyRedacted(deviceList)}`);
        for (const device of deviceList) {
            const deviceId = device.devId!;
            if (
                this.knownDevices[deviceId] &&
                !this.knownDevices[deviceId].connected &&
                this.knownDevices[deviceId].dpIdList?.length
            ) {
                for (const id in device.dps) {
                    if (!Object.prototype.hasOwnProperty.call(device.dps, id)) {
                        continue;
                    }
                    const value = device.dps[id];
                    if (!this.knownDevices[deviceId].dpIdList.includes(parseInt(id, 10))) {
                        this.log.info(
                            `${deviceId}: Unknown datapoint ${id} with value ${value}. Please resync devices`,
                        );
                        continue;
                    }
                    this.setDatapointValue(`${deviceId}.${id}`, value);
                }
            }
        }
        if (onDemand) {
            return;
        }
        this.cloudPollingErrorCounter += errorsThisRun;
        if (retry && errorsThisRun > 0) {
            this.log.error(
                `Cloud polling failed ${errorsThisRun} times, even after a relogin. Disabling cloud polling.`,
            );
            this.stopCloudPolling();
            return;
        }
        if (errorsThisRun === 0) {
            this.cloudPollingErrorCounter = 0;
        }
        if (this.cloudPollingErrorCounter > 10) {
            this.log.error('Too many errors while updating devices from cloud, try a relogin');
            const cloudApi = await this.cloudLogin(
                this.config.cloudUsername,
                this.config.cloudPassword,
                this.config.region,
                this.config.appType,
                this.config.appDeviceId,
                this.config.appSessionId,
                this.config.appRegion,
                this.config.appEndpoint,
            );
            if (this.isStopping) {
                return;
            }
            this.appCloudApi = cloudApi;
            if (this.appCloudApi) {
                await this.updateValuesFromCloud({ retry: true });
            } else {
                this.log.error('Relogin failed, disabling cloud polling');
                this.stopCloudPolling();
            }
            return;
        }
        this.scheduleCloudPolling();
    }

    private async connectMqtt(): Promise<TuyaOpenMQ | null | undefined> {
        if (!this.config.iotCloudAccessId || !this.config.iotCloudAccessSecret) {
            this.log.info('IOT Cloud ID/Secret not configured, disabling real time State updates from Cloud MQTT');
            return null;
        }

        // loaded on demand, because most installations do not use the IoT platform
        const { TuyaSHOpenAPI } = require('./lib/tuya/lib/tuyashopenapi') as typeof TuyaShOpenApiModule;
        const { TuyaOpenMQ } = require('./lib/tuya/lib/tuyamqttapi') as typeof TuyaMqttApiModule;

        let appSchema = 'smartLife'; // default
        switch (this.config.appType) {
            case 'tuya_smart':
                appSchema = 'tuyaSmart';
                break;
            case 'ledvance':
                appSchema = 'ledvance';
                break;
            case 'sylvania':
                appSchema = 'sylvania';
                break;
        }

        const debugLog = { log: (message: unknown): void => this.log.debug(String(message)) };
        const api = new TuyaSHOpenAPI(
            this.config.iotCloudAccessId,
            this.config.iotCloudAccessSecret,
            this.config.cloudUsername,
            this.config.cloudPassword,
            this.config.appPhoneCode || 49,
            appSchema,
            debugLog,
        );

        try {
            await api._refreshAccessTokenIfNeed('/');
        } catch (err) {
            this.log.error(`Login for MQTT failed: ${err}`);
            return;
        }

        /*
        try {
            devices = await api.getDevices()
        } catch (e) {
            // this.log.log(JSON.stringify(e.message));
            this.log.debug('Failed to get device information. Please check if the config.json is correct.')
            return;
        }
        */

        const type = '1.0'; // config.options.projectType == "1" ? "2.0" : "1.0"
        const cloudMqtt = new TuyaOpenMQ(api, type, debugLog, ms => this.delay(ms));
        cloudMqtt.addMessageListener(message => this.onMQTTMessage(message));
        try {
            cloudMqtt.start();
        } catch (err) {
            this.log.error(`MQTT connection failed: ${err.message}`);
            this.log.error('MQTT connection disabled');
            return null;
        }
        if (this.cloudPollingTimeout) {
            this.clearTimeout(this.cloudPollingTimeout);
            this.cloudPollingTimeout = null;
        }
        return cloudMqtt;
    }

    //Handle device deletion, addition, status update
    private async onMQTTMessage(data: OpenMqMessageData): Promise<void> {
        if (this.isStopping) {
            return;
        }
        const message = data as MqttMessage;
        this.lastMqttMessage = Date.now();
        if (message.bizCode && message.bizData) {
            // {"bizCode":"nameUpdate","bizData":{"devId":"34305060807d3a1d7832","uid":"eu1539013901029biqMB","name":"Steckdose irgendwo"},"devId":"34305060807d3a1d7832","productKey":"8FAPq5h6gdV51Vcr","ts":1667689855956,"uuid":"34305060807d3a1d7832"}
            if (message.bizCode === 'nameUpdate') {
                const devId = message.devId;
                const name = message.bizData.name;
                if (this.knownDevices[devId]) {
                    this.log.info(`Device ${devId} got renamed to "${name}"`);
                    this.knownDevices[devId].name = name;
                    void this.extendObject(devId, {
                        common: {
                            name,
                        },
                        native: {
                            name,
                        },
                    });
                }
            } else if (message.bizCode === 'dpNameUpdate') {
                // "message": {"bizCode":"dpNameUpdate","bizData":{"devId":"7815006550029108eb50","name":"Tanne Vitrine","dpId":"3"},"devId":"7815006550029108eb50","productKey":"gl5fdiv1tc9mkvlp","ts":1668105513574,"uuid":"7815006550029108eb50"}
                const devId = message.devId;
                const dpId = message.bizData.dpId;
                const name = message.bizData.name;
                if (this.knownDevices[devId]) {
                    this.log.info(`State ${devId}.${dpId} got renamed to "${name}"`);
                    const dpNameUpdate: Record<string, string | undefined> = {};
                    dpNameUpdate[String(dpId)] = name;
                    void this.extendObject(devId, {
                        native: {
                            dpName: dpNameUpdate,
                            dataPointInfo: {
                                dpName: dpNameUpdate,
                            },
                        },
                    });
                    void this.extendObject(`${devId}.${dpId}`, {
                        common: {
                            name: name,
                        },
                    });
                }
            } else if (message.bizCode === 'delete') {
                // "message": {"bizCode":"delete","bizData":{"devId":"05200020b4e62d16d0a0","uid":"eu1547822492582QDKn8","ownerId":"3246959"},"devId":"05200020b4e62d16d0a0","productKey":"qxJSyTLEtX5WrzA9","ts":1667755216839,"uuid":"05200020b4e62d16d0a0"}
                if (this.knownDevices[message.devId]) {
                    this.log.info(
                        `Cloud-MQTT notify: Device ${message.devId} was deleted. We will stop to reconnect if not connected. Please clean up the objects manually.`,
                    );
                    this.knownDevices[message.devId].stop = true;
                    if (this.knownDevices[message.devId].retryTimeout) {
                        this.clearTimeout(this.knownDevices[message.devId].retryTimeout);
                        this.knownDevices[message.devId].retryTimeout = null;
                    }
                }
            } else if (message.bizCode === 'online') {
                // "message": {"bizCode":"online","bizData":{"time":1667755598},"devId":"bfd3e506bae69c48f5ff9z","productKey":"zqtiam4u","ts":0}
                if (
                    this.knownDevices[message.devId] &&
                    !this.knownDevices[message.devId].connected &&
                    !this.knownDevices[message.devId].noLocalConnection
                ) {
                    this.handleReconnect(message.devId);
                }
                // Battery powered devices wake up, report their values to the cloud and sleep again. MQTT only
                // tells that they came online, so the values are fetched from the app cloud (#667)
                if (
                    this.knownDevices[message.devId] &&
                    !this.knownDevices[message.devId].connected &&
                    this.knownDevices[message.devId].objectsInitialized
                ) {
                    this.scheduleCloudGroupValueUpdate(this.cloudDeviceGroups[message.devId], 5000, true);
                }
            } else if (message.bizCode === 'offline') {
                //"message": {"bizCode":"offline","bizData":{"time":1667762209},"devId":"05200020b4e62d16d0a0","productKey":"qxJSyTLEtX5WrzA9","ts":0}
                // Nothing to do
            } else if (message.bizCode === 'upgradeStatus') {
                // "message": {"bizCode":"upgradeStatus","bizData":{"devId":"bf8a61ec7888662271pk9q","upgradeStatus":"2","moduleType":"0","description":""},"devId":"bf8a61ec7888662271pk9q","productKey":"fbvia0apnlnattcy","ts":1668363150268,"uuid":"1890996e42c622e8"}
                // Nothing to do
            } else if (message.bizCode === 'upgradeProcess') {
                // "message": {"bizCode":"upgradeProcess","bizData":{"devId":"bf02c988bf11156bb2whi9","firmwareType":0,"progress":0},"devId":"bf02c988bf11156bb2whi9","productKey":"40bjtgxrokhcgzzf","ts":1668613053432,"uuid":"4670ca7b24ab7aba"}
                // Nothing to do
            } else if (message.bizCode === 'bindUser') {
                // "message": {"bizCode":"bindUser","bizData":{"devId":"05200020b4e62d16d0a0","uid":"eu1547822492582QDKn8","ownerId":"3246959","uuid":"05200020b4e62d16d0a0","token":"IsQlk3pa"},"devId":"05200020b4e62d16d0a0","productKey":"qxJSyTLEtX5WrzA9","ts":1667756090224,"uuid":"05200020b4e62d16d0a0"}
                if (!this.knownDevices[message.devId]) {
                    try {
                        await this.receiveCloudDevices(this.requireCloudApi(), true);
                    } catch (err) {
                        this.log.error(`Error to receive new cloud devices: ${err.message}`);
                    }
                }
            } else if (message.bizCode === 'event_notify') {
                // "message": {"bizCode":"event_notify","bizData":{"devId":"XXXX","edata":"XXXX","etype":"doorbell"},"devId":"XXX","productKey":"lasivvb8ccnsma4t","ts":1667915051840,"uuid":"XXXX"}
                // Ignore for now
            } else if (message.bizCode === 'p2pSignal') {
                // "message": {"bizCode":"p2pSignal","bizData":..."}
                // Ignore for now
            } else {
                this.log.debug(`Ignore MQTT message for now: ${JSON.stringify(message)}`);
                const sentry = this.sentry;
                sentry?.withScope(scope => {
                    scope.setLevel('info');
                    scope.setExtra('MQTTBizCode', `"message": ${JSON.stringify(message)}`);
                    sentry.captureMessage(`MQTT BizCode ${message.bizCode}`, 'info');
                });
            }
        } else {
            const deviceId = message.devId;
            if (
                this.knownDevices[deviceId] &&
                !this.knownDevices[deviceId].connected &&
                this.knownDevices[deviceId].dpIdList?.length
            ) {
                if (!Array.isArray(message.status)) {
                    // a message without status list threw an unhandled rejection before
                    this.log.debug(`Ignore MQTT message without status: ${JSON.stringify(message)}`);
                    return;
                }
                for (const dpData of message.status) {
                    this.handleMqttStatus(deviceId, message, dpData);
                }
            }
        }
    }

    /** Writes one status entry of an MQTT message */
    private handleMqttStatus(deviceId: string, message: MqttMessage, dpData: MqttStatus): void {
        let ts = dpData.t ? dpData.t * 1000 : message.t ? message.t * 1000 : undefined;
        delete dpData.t;
        delete dpData.code;
        delete dpData.value;
        let dp = Object.keys(dpData);
        if (!dp.length) {
            return;
        }
        if (dp.length > 1) {
            // same as the global isFinite() of the JS version, which converted the key to a number
            dp = dp.filter(d => isFinite(Number(d)));
        }
        if (dp.length !== 1) {
            return;
        }
        const dpId = dp[0];
        const value = dpData[dpId] as DpValue | undefined;
        if (dpId && value !== undefined) {
            if (!this.knownDevices[deviceId].dpIdList!.includes(parseInt(dpId, 10))) {
                this.log.info(
                    `${deviceId}: Unknown datapoint ${dpId} with value ${String(value)}. Please resync devices`,
                );
                return;
            }
            if (typeof ts !== 'number') {
                ts = undefined;
            }
            // as in JS: the value is always written as state object, also if the timestamp is undefined (then "now")
            this.setDatapointValue(`${deviceId}.${dpId}`, value, false, { ts });
        }
    }

    private async onReady(): Promise<void> {
        this.setConnected(false);
        await this.deviceManagement.init();

        if (this.config.cloudUsername && this.config.cloudPassword) {
            try {
                const instObj = await this.getForeignObjectAsync(`system.adapter.${this.namespace}`);
                if (
                    instObj?.common &&
                    typeof instObj.common.restartSchedule === 'string' &&
                    instObj.common.restartSchedule.endsWith('* * * * *')
                ) {
                    delete instObj.common.restartSchedule;
                    this.log.info(`restart schedule by minute found and removed!`);
                    await this.setForeignObjectAsync(`system.adapter.${this.namespace}`, instObj);
                    return;
                }
            } catch (err) {
                this.log.error(`Could not check or adjust the restart schedule: ${err.message}`);
            }
        }

        // The old admin derived this flag from the credentials on every load, so it can be false with stored credentials
        if (this.config.cloudUsername && this.config.cloudPassword && !this.config.storeCloudCredentials) {
            this.log.info('Stored cloud credentials found, set "storeCloudCredentials". Adapter restarts');
            await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, {
                native: { storeCloudCredentials: true },
            });
            return;
        }

        // The old admin stored the numbers as strings, so they are normalized here
        this.config.cloudPollingWhenNotConnected = !!this.config.cloudPollingWhenNotConnected;
        this.config.pollingInterval = parseInt(String(this.config.pollingInterval), 10) || 60;
        if (isNaN(this.config.pollingInterval) || this.config.pollingInterval < 10) {
            this.log.info(`Polling interval ${this.config.pollingInterval} too short, setting to 60s`);
            this.config.pollingInterval = 60;
        } else if (this.config.pollingInterval > 2147482) {
            this.config.pollingInterval = 3600;
        }
        this.config.cloudPollingInterval = parseInt(String(this.config.cloudPollingInterval), 10) || 120;
        if (isNaN(this.config.cloudPollingInterval) || this.config.cloudPollingInterval < 60) {
            if (this.config.cloudPollingWhenNotConnected) {
                this.log.info('Cloud polling interval is too low. Set to 120 seconds');
            }
            this.config.cloudPollingInterval = 120;
        } else if (this.config.cloudPollingInterval > 2147482) {
            this.config.cloudPollingInterval = 3600;
        }

        objectHelper.init(this);

        let devices: ioBroker.DeviceObject[] | undefined;
        try {
            devices = await this.getDevicesAsync();
        } catch {
            // as in JS: an error is treated like no devices
            devices = undefined;
        }
        const devicesToInit = (devices || []).filter(device => !device._id.includes('.groups.'));
        let deviceCnt = devicesToInit.length;
        if (deviceCnt) {
            this.log.debug(`init ${deviceCnt} known devices`);
            for (const device of devicesToInit) {
                // counts every device exactly once, also if its initialization fails
                let counted = false;
                const deviceDone = async (): Promise<void> => {
                    if (!counted) {
                        counted = true;
                        if (!--deviceCnt) {
                            await this.initDone();
                        }
                    }
                };
                if (device._id && device.native) {
                    const id = device._id.substring(this.namespace.length + 1);
                    const native = device.native as TuyaDeviceData;
                    try {
                        await this.initDevice(id, native.productKey, native, ['name'], false, deviceDone);
                    } catch (err) {
                        // before, one broken device stopped the initialization of all following devices
                        this.log.error(`${id}: Cannot initialize device: ${(err as Error).message}`);
                        await deviceDone();
                    }
                } else {
                    await deviceDone();
                }
            }
        } else {
            await this.initDone();
        }
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new TuyaAdapter(options);
} else {
    // otherwise start the instance directly
    (() => new TuyaAdapter())();
}
