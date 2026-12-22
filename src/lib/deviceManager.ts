import { isIPv4 } from 'node:net';
import { join } from 'node:path';

import { I18n, type AdapterInstance } from '@iobroker/adapter-core';
import {
    DeviceManagement,
    type ActionContext,
    type ConfigItemAny,
    type DeviceAction,
    type DeviceControl,
    type DeviceDetails,
    type DeviceInfo,
    type DeviceLoadContext,
    type DeviceRefreshResponse,
    type DeviceStatus,
    type InstanceDetails,
    type InstanceRefreshResponse,
    type StatusIndicator,
} from '@iobroker/dm-utils';

import { BIT_LABELS, CODE_LABELS, CODE_LABELS_WITH_STATES, POSTFIX_LABELS } from './dpLabels';
import type { CloudDeviceGroup, SyncResult, TuyaDeviceData } from './types';

/** Connection data of a device, see `TuyaAdapter.getDeviceConnectionInfo()` */
export interface DeviceConnectionInfo {
    /** connected locally */
    connected: boolean;
    /** not connected locally on purpose (state `noLocalConnection`) */
    noLocalConnection: boolean;
    ip: string;
    /** protocol version, empty if not known yet */
    version: string;
    hasLocalKey: boolean;
    /** ID of the gateway, only for sub devices */
    meshId: string;
}

/** What can be changed in the connection settings of a device */
export interface DeviceConnectionSettings {
    ip: string;
    version: string;
    /** new local key, empty: keep the current one */
    localKey: string;
}

/** What the device manager needs from the adapter */
export interface TuyaDeviceManagerAdapter extends AdapterInstance {
    /** `null` if the device is not initialized (yet) */
    getDeviceConnectionInfo(deviceId: string): DeviceConnectionInfo | null;
    /** true if the adapter is logged in at the app cloud (stored credentials) */
    hasAppCloud(): boolean;
    /** true if the credentials of the app account are stored in the instance settings */
    hasCloudCredentials(): boolean;
    /** Builds up the local connection again, `false` if the device is not connected locally on purpose */
    reconnectDevice(deviceId: string): boolean;
    /** Polls the values at once, locally or via the cloud. `null` if neither is possible */
    readDeviceValues(deviceId: string): 'local' | 'cloud' | null;
    setDeviceConnection(deviceId: string, settings: DeviceConnectionSettings): Promise<void>;
    /** Disconnects the device and deletes its objects; for a gateway also its sub devices */
    removeDevice(deviceId: string): Promise<void>;
    /** Fetches the devices, local keys and schemas from the app cloud again */
    syncWithAppCloud(): Promise<SyncResult>;
}

/** Protocol versions that can be selected in the connection settings */
const PROTOCOL_VERSIONS = ['3.1', '3.2', '3.3', '3.4', '3.5'];

function svgIcon(path: string): string {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="currentColor" d="${path}"/></svg>`;
    return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}

// Material icons (Apache License 2.0)
const ICON_DEVICE = svgIcon(
    'M4 6h18V4H4c-1.1 0-2 .9-2 2v11H0v3h14v-3H4zm19 2h-6c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h6c.55 0 1-.45 1-1V9c0-.55-.45-1-1-1m-1 9h-4v-7h4z',
);
const ICON_GROUP = svgIcon('M3 13h8V3H3zm0 8h8v-6H3zm10 0h8V11h-8zm0-18v6h8V3z');
const ICON_SCENE = svgIcon('M8 5v14l11-7z');
const ICON_CLOUD = svgIcon(
    'M19.35 10.04C18.67 6.59 15.64 4 12 4 9.11 4 6.6 5.64 5.35 8.04 2.34 8.36 0 10.91 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96',
);
const ICON_RECONNECT = svgIcon(
    'M12 4V1L8 5l4 4V6c3.31 0 6 2.69 6 6 0 1.01-.25 1.97-.7 2.8l1.46 1.46C19.54 15.03 20 13.57 20 12c0-4.42-3.58-8-8-8m0 14c-3.31 0-6-2.69-6-6 0-1.01.25-1.97.7-2.8L5.24 7.74C4.46 8.97 4 10.43 4 12c0 4.42 3.58 8 8 8v3l4-4-4-4z',
);
const ICON_POWER = svgIcon(
    'M11 21h-1l1-7H7.5c-.58 0-.57-.32-.38-.66s.05-.08.07-.12C8.48 10.94 10.42 7.54 13 3h1l-1 7h3.5c.49 0 .56.33.47.51l-.07.15C12.96 17.55 11 21 11 21',
);
const ICON_CIRCUIT = svgIcon(
    'M13 3h-2v10h2zm4.83 2.17-1.42 1.42C17.99 7.86 19 9.81 19 12c0 3.87-3.13 7-7 7s-7-3.13-7-7c0-2.19 1.01-4.14 2.58-5.42L6.17 5.17C4.23 6.82 3 9.26 3 12c0 4.97 4.03 9 9 9s9-4.03 9-9c0-2.74-1.23-5.18-3.17-6.83',
);
const ICON_VOLTAGE = svgIcon('M5 4h2.5L12 16.5 16.5 4H19l-5.8 16h-2.4z');
const ICON_CURRENT = svgIcon('M11 4h2l6 16h-2.2l-1.5-4H8.7l-1.5 4H5zm-1.6 10h5.2L12 7z');
const ICON_ENERGY = svgIcon(
    'm20.38 8.57-1.23 1.85a8 8 0 0 1-.22 7.58H5.07A8 8 0 0 1 15.58 6.85l1.85-1.23A10 10 0 0 0 3.35 19a2 2 0 0 0 1.72 1h13.85a2 2 0 0 0 1.74-1 10 10 0 0 0-.27-10.44zm-9.79 6.84a2 2 0 0 0 2.83 0l5.66-8.49-8.49 5.66a2 2 0 0 0 0 2.83',
);
const ICON_TEMPERATURE = svgIcon(
    'M15 13V5c0-1.66-1.34-3-3-3S9 3.34 9 5v8c-1.21.91-2 2.37-2 4 0 2.76 2.24 5 5 5s5-2.24 5-5c0-1.63-.79-3.09-2-4m-4-8c0-.55.45-1 1-1s1 .45 1 1h-1v1h1v2h-1v1h1v2h-2z',
);
const ICON_HUMIDITY = svgIcon(
    'M12 2c-5.33 4.55-8 8.48-8 11.8 0 4.98 3.8 8.2 8 8.2s8-3.22 8-8.2c0-3.32-2.67-7.25-8-11.8',
);

/**
 * Values shown on the card. The first datapoint (by code) with a number value is used. Energy meters often
 * deliver the values only in a combined phase datapoint: then the enhanced state of `phase_a` is used.
 */
const INDICATORS: { id: string; label: string; icon: string; codes: string[]; phaseSuffix?: string }[] = [
    {
        id: 'power',
        label: 'Power',
        icon: ICON_POWER,
        codes: ['cur_power', 'power', 'active_power'],
        phaseSuffix: 'power',
    },
    { id: 'voltage', label: 'Voltage', icon: ICON_VOLTAGE, codes: ['cur_voltage', 'voltage'], phaseSuffix: 'voltage' },
    { id: 'current', label: 'Current', icon: ICON_CURRENT, codes: ['cur_current', 'current'], phaseSuffix: 'current' },
    {
        id: 'energy',
        label: 'Energy',
        icon: ICON_ENERGY,
        codes: ['total_forward_energy', 'forward_energy_total', 'total_energy'],
    },
    {
        id: 'temperature',
        label: 'Temperature',
        icon: ICON_TEMPERATURE,
        codes: ['temp_current', 'va_temperature', 'temp_indoor'],
    },
    {
        id: 'humidity',
        label: 'Humidity',
        icon: ICON_HUMIDITY,
        codes: ['humidity_value', 'va_humidity', 'humidity_indoor'],
    },
];

const BATTERY_CODES = ['battery_percentage', 'va_battery', 'residual_electricity', 'battery_value'];

/** Datapoints shown as switch on the card */
const SWITCH_CODE = /^(switch(_\d+)?|switch_led(_\d+)?|switch_usb\d+|led_switch)$/;

/** Datapoints shown as slider on the card */
const SLIDER_CODE = /^bright_value(_v2|_\d+)?$/;

/**
 * Datapoints of energy meters and circuit breakers. The switches of such devices turn off a whole circuit,
 * so they are only switched after a confirmation.
 */
const CIRCUIT_CODES = ['forward_energy_total', 'total_forward_energy', 'phase_a', 'breaker_id', 'leakage_current'];

/** Datapoints that reset something on the device (energy counter, factory settings, filters, SD card, ...) */
const RESET_CODE = /(^|_)(reset|clear|format)(_|$)|^rd_set$/;

/** More controls do not fit on a card, the rest is in the details */
const MAX_CONTROLS = 6;

function t(key: string, ...args: (string | number)[]): ioBroker.StringOrTranslated {
    try {
        return I18n.getTranslatedObject(key, ...args);
    } catch {
        // not initialized yet
        return key;
    }
}

function nameOf(obj: ioBroker.Object): string {
    const name = obj.common?.name;
    if (typeof name === 'string') {
        return name;
    }
    return name?.en || (name ? Object.values(name).find(v => typeof v === 'string') : '') || obj._id;
}

function codeOf(obj: ioBroker.Object): string {
    return (obj.native as { code?: string } | undefined)?.code || '';
}

/** Name of a state without the Chinese texts of the schema, e.g. `fault 故障上报 short_circuit_alarm` */
function cleanName(name: string): string {
    const cleaned = name
        // the ideographic space is matched by \s
        .replace(/[\p{Script=Han}\u{3001}-\u{303f}\u{ff00}-\u{ffef}]+/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return cleaned || name;
}

/** Joins texts in all languages, e.g. `Phase A` and `Voltage` to `Phase A: Voltage` */
function joinTexts(texts: ioBroker.StringOrTranslated[], separator: string): ioBroker.StringOrTranslated {
    if (texts.every(text => typeof text === 'string')) {
        return texts.join(separator);
    }
    const languages = new Set<string>();
    for (const text of texts) {
        if (typeof text !== 'string') {
            Object.keys(text).forEach(lang => languages.add(lang));
        }
    }
    const result: Record<string, string> = {};
    for (const lang of languages) {
        result[lang] = texts
            .map(text => (typeof text === 'string' ? text : (text as Record<string, string>)[lang] || text.en))
            .join(separator);
    }
    return result as ioBroker.Translated;
}

/** Translated name of a well known datapoint (`src/lib/dpLabels.ts`), `undefined` for all others */
function codeLabel(code: string, obj?: ioBroker.StateObject): ioBroker.StringOrTranslated | undefined {
    if (obj?.common.states && CODE_LABELS_WITH_STATES[code]) {
        return t(CODE_LABELS_WITH_STATES[code]);
    }
    if (obj?.common.type === 'boolean' && code === 'power') {
        // the main switch of some devices
        return t('Switch');
    }
    const label = CODE_LABELS[code] || CODE_LABELS[code.replace(/_v2$/, '')];
    if (label) {
        return t(label);
    }
    // numbered datapoints: switch_2, alarm_set_1, switch_usb1, key_code3
    const match = code.match(/^(.+?)_?(\d+)$/);
    if (match && CODE_LABELS[match[1]]) {
        return joinTexts([t(CODE_LABELS[match[1]]), String(Number(match[2]))], ' ');
    }
    return undefined;
}

/** Name of an enhanced state (`6-voltage` of `phase_a`, `9-3` for bit 3 of a bitmap), `undefined` if not known */
function enhancedLabel(postfix: string, parent: ioBroker.StateObject): ioBroker.StringOrTranslated | undefined {
    if (POSTFIX_LABELS[postfix]) {
        return t(POSTFIX_LABELS[postfix]);
    }
    const bit = postfix.match(/^-(\d+)$/);
    if (!bit) {
        return undefined;
    }
    const bitNames = (parent.native as { property?: { label?: unknown } } | undefined)?.property?.label;
    const bitName = Array.isArray(bitNames) ? bitNames[Number(bit[1])] : undefined;
    if (typeof bitName !== 'string') {
        return undefined;
    }
    return BIT_LABELS[bitName] ? t(BIT_LABELS[bitName]) : bitName;
}

/** Label of a state: the translated name of a well known datapoint, else the name of the state */
function labelOf(
    suffix: string,
    obj: ioBroker.StateObject,
    dps: Record<string, ioBroker.StateObject>,
): ioBroker.StringOrTranslated {
    if (/^\d+$/.test(suffix)) {
        return codeLabel(codeOf(obj), obj) || cleanName(nameOf(obj));
    }
    const match = suffix.match(/^(\d+)(-.+)$/);
    const parent = match ? dps[match[1]] : undefined;
    if (match && parent) {
        const part = enhancedLabel(match[2], parent);
        if (part) {
            return joinTexts([codeLabel(codeOf(parent), parent) || cleanName(nameOf(parent)), part], ': ');
        }
    }
    return cleanName(nameOf(obj));
}

/** `Power (19)` in all languages */
function withSuffix(label: ioBroker.StringOrTranslated, suffix: string): ioBroker.StringOrTranslated {
    return joinTexts([label, `(${suffix})`], ' ');
}

/** The device is an energy meter or a circuit breaker */
function switchesCircuit(dps: Record<string, ioBroker.StateObject>): boolean {
    return Object.values(dps).some(obj => CIRCUIT_CODES.includes(codeOf(obj)));
}

/** Datapoint ID first numerically, then the enhanced states (`6-power`) after their datapoint */
function compareStateIds(a: string, b: string): number {
    const diff = (parseInt(a, 10) || 0) - (parseInt(b, 10) || 0);
    return diff || a.localeCompare(b);
}

/** `state` item of the details panel */
type StateItem = Extract<ConfigItemAny, { type: 'state' }>;

/** Objects of the instance, sorted by device */
interface ObjectIndex {
    devices: ioBroker.DeviceObject[];
    groups: ioBroker.DeviceObject[];
    scenes: ioBroker.StateObject[];
    /** state objects by device ID (`<devId>` or `groups.<id>`), the key is the last part of the state ID */
    states: Record<string, Record<string, ioBroker.StateObject>>;
}

/**
 * Device manager of the adapter (`@iobroker/dm-utils`): one card per device, device group and scene.
 *
 * Everything that changes a device goes through the states (not acknowledged writes, handled by the callbacks
 * registered with `objectHelper`) or through `TuyaDeviceManagerAdapter`, so the device manager does not need
 * to know the internals of the connection handling.
 */
export class TuyaDeviceManagement extends DeviceManagement<TuyaDeviceManagerAdapter> {
    /** Loads the translations. Must be called in onReady: the system language is read from the objects */
    public async init(): Promise<void> {
        try {
            // the texts are in the i18n files of the admin dialog (build/lib -> admin/i18n)
            await I18n.init(join(__dirname, '..', '..', 'admin'), this.adapter);
        } catch (err) {
            this.adapter.log.error(`Cannot load the translations of the device manager: ${(err as Error).message}`);
        }
    }

    private full(id: string): string {
        return `${this.adapter.namespace}.${id}`;
    }

    private async indexObjects(): Promise<ObjectIndex> {
        const objects = await this.adapter.getAdapterObjectsAsync();
        const prefix = `${this.adapter.namespace}.`;
        const index: ObjectIndex = { devices: [], groups: [], scenes: [], states: {} };
        for (const obj of Object.values(objects)) {
            if (!obj?._id?.startsWith(prefix)) {
                continue;
            }
            const parts = obj._id.substring(prefix.length).split('.');
            if (obj.type === 'device') {
                if (parts.length === 1) {
                    index.devices.push(obj);
                } else if (parts.length === 2 && parts[0] === 'groups') {
                    index.groups.push(obj);
                }
            } else if (obj.type === 'state') {
                let deviceId: string | undefined;
                if (parts[0] === 'scenes') {
                    if (parts.length === 2) {
                        index.scenes.push(obj);
                    }
                } else if (parts[0] === 'groups') {
                    deviceId = parts.length === 3 ? `groups.${parts[1]}` : undefined;
                } else if (parts.length === 2 && parts[0] !== 'info') {
                    deviceId = parts[0];
                }
                if (deviceId) {
                    index.states[deviceId] = index.states[deviceId] || {};
                    index.states[deviceId][parts[parts.length - 1]] = obj;
                }
            }
        }
        const byName = (a: ioBroker.Object, b: ioBroker.Object): number =>
            nameOf(a).localeCompare(nameOf(b), undefined, { numeric: true, sensitivity: 'base' });
        index.devices.sort(byName);
        index.groups.sort(byName);
        index.scenes.sort(byName);
        return index;
    }

    protected override getInstanceInfo(): InstanceDetails {
        return {
            apiVersion: 'v3',
            identifierLabel: t('Device ID'),
            actions: [
                {
                    id: 'cloudSync',
                    icon: ICON_CLOUD,
                    title: t('Sync with app cloud'),
                    description: t('Reads the devices, local keys and schemas from the app account again'),
                    handler: (context: ActionContext): Promise<InstanceRefreshResponse> => this.onCloudSync(context),
                },
            ],
        };
    }

    protected override async loadDevices(context: DeviceLoadContext<string>): Promise<void> {
        const index = await this.indexObjects();
        const states = await this.adapter.getStatesAsync('*');
        context.setTotalDevices(index.devices.length + index.groups.length + index.scenes.length);
        for (const obj of index.devices) {
            context.addDevice(this.getDeviceCard(obj, index, states));
        }
        for (const obj of index.groups) {
            context.addDevice(this.getGroupCard(obj, index, states));
        }
        for (const obj of index.scenes) {
            context.addDevice(this.getSceneCard(obj));
        }
    }

    protected override async getDeviceDetails(id: string): Promise<DeviceDetails<string> | { error: string }> {
        const index = await this.indexObjects();
        const obj = index.devices.find(o => o._id === this.full(id)) || index.groups.find(o => o._id === this.full(id));
        if (!obj) {
            return { error: `Unknown device ${id}` };
        }
        return id.startsWith('groups.')
            ? this.getGroupDetails(id, obj, index)
            : this.getDeviceDetailsPanel(id, obj, index);
    }

    // ---------------------------------------------------------------------------------------------
    // Cards

    /** First state of the device with one of the codes (in the order of the codes) */
    private findByCode(
        dps: Record<string, ioBroker.StateObject>,
        codes: string[],
        type?: ioBroker.CommonType,
    ): [string, ioBroker.StateObject] | undefined {
        for (const code of codes) {
            for (const [suffix, obj] of Object.entries(dps)) {
                if ((obj.native as { code?: string })?.code === code && (!type || obj.common.type === type)) {
                    return [suffix, obj];
                }
            }
        }
        return undefined;
    }

    private getIndicators(deviceId: string, dps: Record<string, ioBroker.StateObject>): StatusIndicator[] {
        const indicators: StatusIndicator[] = [];
        const phase = this.findByCode(dps, ['phase_a']);
        INDICATORS.forEach((def, order) => {
            let found = this.findByCode(dps, def.codes, 'number');
            if (!found && phase && def.phaseSuffix && dps[`${phase[0]}-${def.phaseSuffix}`]) {
                const suffix = `${phase[0]}-${def.phaseSuffix}`;
                found = [suffix, dps[suffix]];
            }
            if (found) {
                indicators.push({
                    id: def.id,
                    value: { stateId: this.full(`${deviceId}.${found[0]}`) },
                    icon: def.icon,
                    showValue: true,
                    unit: found[1].common.unit,
                    tooltip: t(def.label),
                    order: (order + 1) * 10,
                });
            }
        });
        return indicators;
    }

    /**
     * Switches and sliders of the card. The switches of energy meters and circuit breakers are no controls
     * (they cannot ask before switching): an indicator shows the state and its click asks via an action.
     */
    private getControls(
        deviceId: string,
        deviceName: string,
        dps: Record<string, ioBroker.StateObject>,
        states: Record<string, ioBroker.State>,
    ): { controls: DeviceControl<string>[]; indicators: StatusIndicator[]; actions: DeviceAction<string>[] } {
        const controls: DeviceControl<string>[] = [];
        const indicators: StatusIndicator[] = [];
        const actions: DeviceAction<string>[] = [];
        const circuit = switchesCircuit(dps);
        for (const suffix of Object.keys(dps).sort(compareStateIds)) {
            const obj = dps[suffix];
            const code = codeOf(obj);
            if (!obj.common.write || controls.length + actions.length >= MAX_CONTROLS) {
                continue;
            }
            const stateId = this.full(`${deviceId}.${suffix}`);
            const label = labelOf(suffix, obj, dps);
            const handler = async (
                _deviceId: string,
                _controlId: string,
                value: string | number | boolean | null,
            ): Promise<ioBroker.State> => {
                // not acknowledged: the value is sent to the device by the state change handler of the adapter
                await this.adapter.setForeignStateAsync(stateId, value, false);
                return { val: value, ack: false, ts: Date.now(), lc: Date.now(), from: '', q: 0 };
            };
            if (obj.common.type === 'boolean' && SWITCH_CODE.test(code)) {
                if (circuit) {
                    indicators.push({
                        id: `dp_${suffix}`,
                        value: { stateId },
                        icon: ICON_CIRCUIT,
                        color: 'inactive',
                        colorOn: 'ok',
                        hideIfEmpty: false,
                        tooltip: label,
                        actionId: `switch_${suffix}`,
                        order: 5,
                    });
                    actions.push({
                        id: `switch_${suffix}`,
                        icon: ICON_CIRCUIT,
                        description: label,
                        handler: (_deviceId: string, context: ActionContext) =>
                            this.onCircuitSwitch(stateId, deviceName, context),
                    });
                } else {
                    controls.push({
                        id: `dp_${suffix}`,
                        type: 'switch',
                        stateId,
                        state: states[stateId],
                        label,
                        handler,
                    });
                }
            } else if (obj.common.type === 'number' && SLIDER_CODE.test(code)) {
                controls.push({
                    id: `dp_${suffix}`,
                    type: 'slider',
                    stateId,
                    state: states[stateId],
                    label,
                    min: obj.common.min,
                    max: obj.common.max,
                    unit: obj.common.unit,
                    handler,
                });
            }
        }
        return { controls, indicators, actions };
    }

    private getDeviceCard(
        obj: ioBroker.DeviceObject,
        index: ObjectIndex,
        states: Record<string, ioBroker.State>,
    ): DeviceInfo<string> {
        const id = obj._id.substring(this.adapter.namespace.length + 1);
        const native = (obj.native || {}) as TuyaDeviceData;
        const connection = this.adapter.getDeviceConnectionInfo(id);
        const meshId = connection?.meshId || native.meshId || '';
        const noLocalConnection = connection
            ? connection.noLocalConnection
            : states[this.full(`${id}.noLocalConnection`)]?.val === true;
        const dps = index.states[id] || {};

        const status: DeviceStatus = {};
        // sub devices have no own connection, the one of the gateway is shown
        const onlineId = `${meshId || id}.online`;
        if (index.states[meshId || id]?.online) {
            status.connection = {
                stateId: this.full(onlineId),
                mapping: { true: 'connected', false: 'disconnected' },
            };
        }
        const battery = this.findByCode(dps, BATTERY_CODES, 'number');
        if (battery) {
            status.battery = { stateId: this.full(`${id}.${battery[0]}`) };
        }

        const switching = this.getControls(id, nameOf(obj), dps, states);
        const indicators = [...switching.indicators, ...this.getIndicators(id, dps)];
        if (noLocalConnection) {
            indicators.unshift({ id: 'cloudOnly', icon: ICON_CLOUD, color: 'info', tooltip: t('Only via the cloud') });
        }

        const actions: DeviceAction<string>[] = [
            ...switching.actions,
            {
                id: 'poll',
                icon: 'refresh',
                description: t('Read values now'),
                handler: (deviceId: string, context: ActionContext) => this.onReadValues(deviceId, context),
            },
        ];
        if (!meshId) {
            if (!noLocalConnection) {
                actions.push({
                    id: 'reconnect',
                    icon: ICON_RECONNECT,
                    description: t('Connect again'),
                    handler: (deviceId: string, context: ActionContext) => this.onReconnect(deviceId, context),
                });
            }
            actions.push({
                id: 'settings',
                icon: 'settings',
                description: t('Connection settings'),
                handler: (deviceId: string, context: ActionContext) => this.onSettings(deviceId, context),
            });
        }
        actions.push({
            id: 'delete',
            icon: 'delete',
            description: t('Delete device'),
            confirmation: index.devices.some(device => device.native?.meshId === id)
                ? t('deleteGatewayConfirmation')
                : t('deleteDeviceConfirmation'),
            handler: (deviceId: string, context: ActionContext) => this.onDelete(deviceId, context),
        });

        return {
            id,
            identifier: id,
            name: obj.common.name,
            // the picture of the app, only known for devices from the cloud sync
            icon:
                typeof native.iconUrl === 'string' && native.iconUrl.startsWith('https://')
                    ? native.iconUrl
                    : ICON_DEVICE,
            group: { key: 'devices', name: t('Devices'), icon: ICON_DEVICE },
            status,
            indicators,
            controls: switching.controls,
            actions,
            hasDetails: true,
        };
    }

    private getGroupCard(
        obj: ioBroker.DeviceObject,
        index: ObjectIndex,
        states: Record<string, ioBroker.State>,
    ): DeviceInfo<string> {
        const id = obj._id.substring(this.adapter.namespace.length + 1);
        const dps = index.states[id] || {};
        const switching = this.getControls(id, nameOf(obj), dps, states);
        return {
            id,
            identifier: String((obj.native as Partial<CloudDeviceGroup>)?.id ?? id),
            name: obj.common.name,
            icon: ICON_GROUP,
            group: { key: 'groups', name: t('Device groups'), icon: ICON_GROUP },
            indicators: [...switching.indicators, ...this.getIndicators(id, dps)],
            controls: switching.controls,
            actions: switching.actions.length ? switching.actions : undefined,
            hasDetails: true,
        };
    }

    private getSceneCard(obj: ioBroker.StateObject): DeviceInfo<string> {
        const id = obj._id.substring(this.adapter.namespace.length + 1);
        return {
            id,
            identifier: id.substring('scenes.'.length),
            name: obj.common.name,
            icon: ICON_SCENE,
            group: { key: 'scenes', name: t('Scenes'), icon: ICON_SCENE },
            controls: [
                {
                    id: 'run',
                    type: 'button',
                    icon: 'play',
                    label: t('Run scene'),
                    handler: async (): Promise<ioBroker.State> => {
                        // the scene is triggered via the app cloud by the state change handler of the adapter
                        await this.adapter.setForeignStateAsync(obj._id, true, false);
                        return { val: true, ack: false, ts: Date.now(), lc: Date.now(), from: '', q: 0 };
                    },
                },
            ],
        };
    }

    // ---------------------------------------------------------------------------------------------
    // Details

    private header(text: ioBroker.StringOrTranslated): ConfigItemAny {
        return { type: 'header', text, size: 4, newLine: true, xs: 12 };
    }

    private staticItem(
        label: ioBroker.StringOrTranslated,
        data: ioBroker.StringOrTranslated | number | boolean,
    ): ConfigItemAny {
        return { type: 'staticInfo', label, data, xs: 12, sm: 6 };
    }

    private stateItem(stateId: string, label: ioBroker.StringOrTranslated, obj?: ioBroker.StateObject): StateItem {
        const item: StateItem = {
            type: 'state',
            oid: stateId,
            foreign: true,
            label,
            unit: obj?.common.unit,
            xs: 12,
            sm: 6,
        };
        if (obj?.common.write) {
            // base64 data (raw datapoints) is not edited here
            if (obj.common.role === 'button') {
                item.control = 'button';
            } else if (obj.common.type === 'boolean') {
                item.control = 'switch';
            } else if (obj.common.states) {
                item.control = 'select';
            } else if (obj.common.type === 'number') {
                item.control = 'number';
            } else if (
                obj.common.type === 'string' &&
                (obj.native as { property?: { type?: string } })?.property?.type !== 'raw'
            ) {
                item.control = 'input';
            }
        }
        return item;
    }

    /** All datapoints (and enhanced states) of a device or device group */
    private datapointItems(deviceId: string, index: ObjectIndex, skip: string[]): Record<string, ConfigItemAny> {
        const items: Record<string, ConfigItemAny> = {};
        const dps = index.states[deviceId] || {};
        const circuit = switchesCircuit(dps);
        const suffixes = Object.keys(dps)
            .filter(suffix => !skip.includes(suffix))
            .sort(compareStateIds);
        if (suffixes.length) {
            items._datapoints = this.header(t('Data points'));
            for (const suffix of suffixes) {
                const obj = dps[suffix];
                const item = this.stateItem(
                    this.full(`${deviceId}.${suffix}`),
                    withSuffix(labelOf(suffix, obj, dps), suffix),
                    obj,
                );
                const code = codeOf(obj);
                if (code && /^\d+$/.test(suffix)) {
                    // the Tuya name of the datapoint, the label is translated
                    item.tooltip = code;
                }
                if (obj.common.write && obj.common.type === 'boolean') {
                    // only buttons and switches of a state item can ask for a confirmation
                    if (RESET_CODE.test(code)) {
                        // writing true triggers the reset, the state shows nothing useful
                        item.control = 'button';
                        item.confirm = { condition: 'true', type: 'warning', text: t('resetConfirmation') };
                    } else if (circuit && SWITCH_CODE.test(code)) {
                        item.confirm = { condition: 'true', type: 'warning', text: t('circuitSwitchConfirmation') };
                    }
                }
                items[`dp_${suffix}`] = item;
            }
        }
        return items;
    }

    private getDeviceDetailsPanel(id: string, obj: ioBroker.DeviceObject, index: ObjectIndex): DeviceDetails<string> {
        const native = (obj.native || {}) as TuyaDeviceData;
        const connection = this.adapter.getDeviceConnectionInfo(id);
        const meshId = connection?.meshId || native.meshId || '';
        const dps = index.states[id] || {};
        const items: Record<string, ConfigItemAny> = {
            _connection: this.header(t('Connection')),
        };
        if (meshId) {
            const gateway = index.devices.find(o => o._id === this.full(meshId));
            items.gateway = this.staticItem(t('Gateway'), gateway ? `${nameOf(gateway)} (${meshId})` : meshId);
            if (index.states[meshId]?.online) {
                items.online = this.stateItem(this.full(`${meshId}.online`), t('Connected locally'));
            }
        } else {
            if (dps.online) {
                items.online = this.stateItem(this.full(`${id}.online`), t('Connected locally'));
            }
            items.ip = this.staticItem(t('IP address'), connection?.ip || native.ip || '—');
            items.version = this.staticItem(
                t('Protocol version'),
                connection?.version || native.version || t('Automatic'),
            );
            items.localKey = this.staticItem(
                t('Local key'),
                connection?.hasLocalKey || native.localKey ? t('available') : t('missing'),
            );
            if (dps.noLocalConnection) {
                items.noLocalConnection = this.stateItem(
                    this.full(`${id}.noLocalConnection`),
                    t('Do not connect locally'),
                    dps.noLocalConnection,
                );
            }
        }

        Object.assign(items, this.datapointItems(id, index, ['online', 'ip', 'noLocalConnection', 'meshParent']));

        items._info = this.header(t('Device info'));
        items.deviceId = this.staticItem(t('Device ID'), id);
        if (native.productKey) {
            items.productKey = this.staticItem(t('Product key'), native.productKey);
        }
        if (native.productId && native.productId !== native.productKey) {
            items.productId = this.staticItem(t('Product ID'), native.productId);
        }
        const moduleMap = native.moduleMap as Record<string, { verSw?: string } | undefined> | undefined;
        if (moduleMap && typeof moduleMap === 'object') {
            for (const [module, info] of Object.entries(moduleMap)) {
                if (info?.verSw) {
                    items[`firmware_${module}`] = this.staticItem(t('Firmware (%s)', module), info.verSw);
                }
            }
        }
        return { id, schema: { type: 'panel', items } };
    }

    private getGroupDetails(id: string, obj: ioBroker.DeviceObject, index: ObjectIndex): DeviceDetails<string> {
        const group = (obj.native || {}) as Partial<CloudDeviceGroup>;
        const items: Record<string, ConfigItemAny> = this.datapointItems(id, index, []);
        if (Array.isArray(group.children) && group.children.length) {
            items._members = this.header(t('Members'));
            group.children.forEach((childId, i) => {
                const child = index.devices.find(o => o._id === this.full(childId));
                items[`member_${i}`] = this.staticItem(child ? nameOf(child) : childId, childId);
            });
        }
        return { id, schema: { type: 'panel', items } };
    }

    // ---------------------------------------------------------------------------------------------
    // Actions

    private async onCloudSync(context: ActionContext): Promise<InstanceRefreshResponse> {
        if (!this.adapter.hasAppCloud()) {
            await context.showMessage(
                t(this.adapter.hasCloudCredentials() ? 'cloudNotLoggedIn' : 'cloudSyncNotPossible'),
            );
            return { refresh: false };
        }
        const progress = await context.openProgress(t('Syncing with the app cloud...'), { indeterminate: true });
        let message: ioBroker.StringOrTranslated;
        try {
            const result = await this.adapter.syncWithAppCloud();
            message = t(
                '%s devices and %s schemas received from the app cloud',
                result.deviceCount,
                result.schemaCount,
            );
        } catch (err) {
            message = t('Sync with the app cloud failed: %s', (err as Error).message);
        }
        await progress.close();
        await context.showMessage(message);
        return { refresh: true };
    }

    /** Switch of an energy meter or circuit breaker, only after a confirmation */
    private async onCircuitSwitch(
        stateId: string,
        deviceName: string,
        context: ActionContext,
    ): Promise<DeviceRefreshResponse<string>> {
        try {
            const state = await this.adapter.getForeignStateAsync(stateId);
            const on = !!state?.val;
            if (await context.showConfirmation(t(on ? 'switchOffConfirmation' : 'switchOnConfirmation', deviceName))) {
                // not acknowledged: the value is sent to the device by the state change handler of the adapter
                await this.adapter.setForeignStateAsync(stateId, !on, false);
            }
        } catch (err) {
            await context.showMessage(err.message);
        }
        return { refresh: 'none' };
    }

    private async onReadValues(deviceId: string, context: ActionContext): Promise<DeviceRefreshResponse<string>> {
        let result: ReturnType<TuyaDeviceManagerAdapter['readDeviceValues']>;
        try {
            result = this.adapter.readDeviceValues(deviceId);
        } catch (err) {
            await context.showMessage(err.message);
            return { refresh: 'none' };
        }
        await context.showMessage(
            result ? t('Values requested') : t('The device is not connected and there is no cloud connection'),
        );
        return { refresh: 'none' };
    }

    private async onReconnect(deviceId: string, context: ActionContext): Promise<DeviceRefreshResponse<string>> {
        let result: boolean;
        try {
            result = this.adapter.reconnectDevice(deviceId);
        } catch (err) {
            await context.showMessage(err.message);
            return { refresh: 'none' };
        }
        await context.showMessage(result ? t('Connection is set up again') : t('The device is not connected locally'));
        return { refresh: 'none' };
    }

    private async onSettings(deviceId: string, context: ActionContext): Promise<DeviceRefreshResponse<string>> {
        const connection = this.adapter.getDeviceConnectionInfo(deviceId);
        if (!connection) {
            await context.showMessage(t('The device is not initialized yet'));
            return { refresh: 'none' };
        }
        const versions =
            PROTOCOL_VERSIONS.includes(connection.version) || !connection.version
                ? PROTOCOL_VERSIONS
                : [...PROTOCOL_VERSIONS, connection.version];
        const result = await context.showForm(
            {
                type: 'panel',
                items: {
                    noLocalConnection: {
                        type: 'checkbox',
                        label: t('Do not connect locally'),
                        newLine: true,
                        xs: 12,
                    },
                    ip: {
                        type: 'text',
                        label: t('IP address'),
                        help: t('Empty: the IP address is taken from the UDP broadcast of the device'),
                        newLine: true,
                        xs: 12,
                        sm: 6,
                    },
                    version: {
                        type: 'select',
                        label: t('Protocol version'),
                        options: [
                            { label: t('Automatic'), value: '' },
                            ...versions.map(version => ({ label: version, value: version })),
                        ],
                        xs: 12,
                        sm: 6,
                    },
                    localKey: {
                        type: 'password',
                        label: t('Local key'),
                        help: connection.hasLocalKey ? t('localKeyKeepHelp') : undefined,
                        newLine: true,
                        xs: 12,
                    },
                },
            },
            {
                data: {
                    noLocalConnection: connection.noLocalConnection,
                    ip: connection.ip,
                    version: connection.version,
                    localKey: '',
                },
                title: t('Connection settings'),
                buttons: ['apply', 'cancel'],
            },
        );
        if (!result) {
            return { refresh: 'none' };
        }
        const settings: DeviceConnectionSettings = {
            ip: String(result.ip ?? '').trim(),
            version: String(result.version ?? ''),
            localKey: String(result.localKey ?? '').trim(),
        };
        if (settings.ip && !isIPv4(settings.ip)) {
            await context.showMessage(t('Invalid IP address'));
            return { refresh: 'none' };
        }
        try {
            await this.adapter.setDeviceConnection(deviceId, settings);
            if (!!result.noLocalConnection !== connection.noLocalConnection) {
                // handled by the state change handler of the adapter
                await this.adapter.setStateAsync(`${deviceId}.noLocalConnection`, !!result.noLocalConnection, false);
            }
        } catch (err) {
            await context.showMessage((err as Error).message);
            return { refresh: 'none' };
        }
        await context.showMessage(t('Settings saved'));
        return { refresh: 'devices' };
    }

    private async onDelete(deviceId: string, context: ActionContext): Promise<DeviceRefreshResponse<string>> {
        try {
            await this.adapter.removeDevice(deviceId);
        } catch (err) {
            await context.showMessage((err as Error).message);
        }
        // also removes the cards of deleted sub devices
        return { refresh: 'devices' };
    }
}
