import type TuyaDevice from 'tuyapi';

/** Value of a Tuya datapoint as delivered by the device, the cloud or MQTT */
export type DpValue = string | number | boolean | null;

/** Datapoint values by datapoint ID */
export type Dps = Record<string, DpValue>;

/** Entry of lib/schema.json and `schemaInfo` of the Tuya app API: both fields are JSON strings */
export interface SchemaInfo {
    schema: string;
    schemaExt: string;
}

/** `property` of a schema definition */
export interface SchemaProperty {
    /** Local schema: value, bool, string, enum, bitmap, raw; cloud schema: Integer, Boolean, Json, Enum */
    type: string;
    unit?: string;
    min?: number;
    max?: number;
    step?: number;
    scale?: number;
    maxlen?: number;
    range?: string[];
    label?: string[];
}

/** One datapoint of a parsed product schema */
export interface SchemaDefinition {
    id: number;
    code: string;
    /** `obj` or `raw` */
    type: string;
    /** `rw`, `ro` or `wr` */
    mode: string;
    name?: string;
    desc?: string;
    property?: SchemaProperty;
    [key: string]: unknown;
}

/** One entry of a parsed `schemaExt` */
export interface SchemaExtDefinition {
    id: number;
    inputType?: string;
    inputStyle?: string;
    complexType?: string;
}

/** Result of `SchemaMapper.getSchema()` */
export interface ParsedSchema {
    schema: SchemaDefinition[];
    schemaExt: SchemaExtDefinition[] | null;
}

/**
 * State definition created from a schema or from received data.
 * `id`, `native` and `encoding` are removed before the rest is used as `common` of the state object -
 * so `scale` and `states` end up in `common` (that is how the objects always looked).
 */
export interface DatapointDefinition {
    id?: number | string;
    type: 'number' | 'boolean' | 'string';
    name: string;
    role: string;
    read: boolean;
    write: boolean;
    unit?: string;
    min?: number;
    max?: number;
    scale?: number;
    states?: Record<string, string>;
    encoding?: 'base64';
    native?: SchemaDefinition | Record<string, never>;
}

/** Infrared remote control record (`tuya.m.infrared.record.get`) */
export interface InfraredRecord {
    devTypeId: number | string;
    vender: number | string;
    remoteId: number | string;
    [key: string]: unknown;
}

/** One key of an infrared remote control */
export interface InfraredKey {
    key: string;
    keyName?: string;
    compressPulse: string;
    [key: string]: unknown;
}

/** Key data of an infrared remote control (`tuya.m.infrared.keydata.get`) */
export interface InfraredKeyData {
    head: string;
    keyCodeList?: InfraredKey[];
    [key: string]: unknown;
}

/**
 * Data about a device, merged from the UDP discovery, the Tuya app cloud / proxy and the stored object.
 * It is stored as `native` of the device object.
 */
export interface TuyaDeviceData {
    devId?: string;
    gwId?: string;
    productKey?: string;
    productId?: string;
    name?: string;
    ip?: string;
    localKey?: string;
    version?: string;
    meshId?: string;
    cid?: string;
    /** `false` for devices from the cloud/proxy: the schema is then taken from lib/schema.json */
    schema?: SchemaDefinition[] | false;
    schemaExt?: SchemaExtDefinition[] | null;
    dps?: Dps;
    dpName?: Record<string, string>;
    dpCodes?: Record<string, SchemaDefinition>;
    useRefreshToGet?: boolean;
    otaInfo?: {
        otaModuleMap?: {
            zigbee?: unknown;
            subpieces?: unknown;
            infrared?: unknown;
        };
    };
    deviceTopo?: {
        nodeId?: string;
    };
    infraRed?: {
        record: InfraredRecord;
        keyData: InfraredKeyData;
    };
    dataPointInfo?: {
        dps?: Dps;
        dpName?: Record<string, string>;
    };
    communication?: {
        communicationNode?: string;
    };
    /** Typo kept on purpose: this is how the group ID always was stored in the device objects */
    groudId?: string | number;
    [key: string]: unknown;
}

/** Runtime information about a known device */
export interface KnownDevice {
    data: TuyaDeviceData;
    device?: LocalTuyaDevice | null;
    errorcount: number;
    connected?: boolean;
    stop?: boolean;
    localKey?: string;
    version?: string;
    ip?: string;
    name?: string;
    meshId?: string;
    cid?: string;
    dpIdList?: number[];
    objectsInitialized?: boolean;
    noLocalConnection?: boolean;
    useRefreshToGet?: boolean;
    refreshDpList?: number[];
    waitingForRefresh?: boolean;
    waitForDisconnect?: boolean;
    deepCheckNextData?: number;
    pollingTimeout?: ioBroker.Timeout | null;
    reconnectTimeout?: ioBroker.Timeout | null;
    /** Next connection attempt after the device was given up because of too many errors */
    retryTimeout?: ioBroker.Timeout | null;
    /** Number of these attempts since the device delivered data the last time */
    connectRetries?: number;
    /** tuyapi refused the local key (wrong length) and the error was logged; logged again after a valid key */
    invalidLocalKeyLogged?: boolean;
}

/** Parameters of `TuyaDevice.set()`, also the variants that the bundled typings of tuyapi do not know */
export interface LocalSetOptions {
    cid?: string;
    devId?: string;
    multiple?: boolean;
    data?: Dps;
    dps?: number | number[];
    set?: DpValue;
}

/** Event data of `data` and `dp-refresh` */
export interface LocalDeviceData {
    dps?: Dps;
    cid?: string;
}

/**
 * The parts of a tuyapi device that are used here. The bundled typings of tuyapi are incomplete
 * (e.g. a list of DPs for `set()` and `_dpRefreshIds` are missing).
 */
export interface LocalTuyaDevice {
    connect(): Promise<boolean>;
    disconnect(): void;
    get(options: { cid?: string }): Promise<unknown>;
    refresh(options: { cid?: string; requestedDPS?: number[] }): Promise<unknown>;
    set(options: LocalSetOptions): Promise<unknown>;
    emit(event: 'dp-refresh', data: { dps: unknown }): boolean;
    on(event: 'data' | 'dp-refresh', listener: (data: unknown) => void | Promise<void>): unknown;
    on(event: 'connected' | 'disconnected', listener: () => void): unknown;
    on(event: 'error', listener: (err: unknown) => void): unknown;
    /** DPs that are requested by `refresh()` - internal property of tuyapi */
    _dpRefreshIds: number[];
}

/** Constructor of tuyapi, typed with `LocalTuyaDevice` */
export type LocalTuyaDeviceConstructor = new (
    options: ConstructorParameters<typeof TuyaDevice>[0] & { version?: string | number },
) => LocalTuyaDevice;

/** Location ("home") of the Tuya app account (`tuya.m.location.list`) */
export interface CloudLocation {
    groupId: number | string;
    name?: string;
    [key: string]: unknown;
}

/** Schema information of a product (`tuya.m.device.ref.info.my.list`) */
export interface CloudSchemaInfo {
    id: string;
    schemaInfo: SchemaInfo;
    [key: string]: unknown;
}

/** Scene of the Tuya app (`tuya.m.linkage.rule.query`) */
export interface CloudScene {
    id: string;
    name: string;
    groupId?: number | string;
    [key: string]: unknown;
}

/** Device group of the Tuya app (`tuya.m.my.group.device.group.list`) */
export interface CloudDeviceGroup {
    id: string;
    name?: string;
    productId?: string;
    dps: Dps;
    dpName?: Record<string, string>;
    gid?: number | string;
    children?: string[];
    groupSchema?: ParsedSchema | null;
    dpIdList?: number[];
    pollingTimeout?: ioBroker.Timeout | null;
    [key: string]: unknown;
}

/** Relations of devices to device groups (`tuya.m.my.group.device.relation.list`) */
export interface CloudDeviceGroupRelations {
    '5'?: {
        id: string;
        children?: {
            '6'?: { id: string }[];
        };
    }[];
    [key: string]: unknown;
}

/** One datapoint of a device group (`s.m.dev.group.dp.get`) */
export interface CloudDeviceGroupDp {
    dpId: string | number;
    value: DpValue;
}

/** Response of the login of the Tuya app API */
export interface CloudLoginResult {
    sid: string;
    phoneCode?: string;
    [key: string]: unknown;
}

/** One answer inside a response of the Tuya app API, as seen by the proxy */
export interface ProxyApiResult {
    a: string;
    result: unknown;
    success?: boolean;
    v?: string;
    status?: string;
}

/** Response of the Tuya app API as seen by the proxy */
export interface ProxyResponse {
    /** `ProxyApiResult[]` for the relevant answers, a string for answers of unsupported app versions */
    result?: unknown;
}

/** Message received via the Tuya IoT platform MQTT connection */
export interface MqttMessage {
    devId: string;
    bizCode?: string;
    bizData?: {
        devId?: string;
        name?: string;
        dpId?: string;
        [key: string]: unknown;
    };
    productKey?: string;
    status?: MqttStatus[];
    t?: number;
    ts?: number;
    [key: string]: unknown;
}

/** One status entry of an MQTT message: `{ "<dpId>": value, code, value, t }` */
export interface MqttStatus {
    t?: number;
    code?: string;
    value?: unknown;
    [dpId: string]: unknown;
}

/** Function that converts a value from the device into the value of the state */
export type ValueHandler = (value: DpValue | undefined) => ioBroker.StateValue | undefined;

/** Enhanced state that is calculated from a datapoint, see enhanced_logic.ts */
export interface EnhancedValueHandler {
    id: string;
    handler: (dpValue: unknown, isGroupValue?: boolean) => ioBroker.StateValue;
}

/** Message payload of `startProxy` / `adminStartProxy` */
export interface StartProxyMessage {
    proxyPort: number | string;
    proxyWebPort: number | string;
}

/** Message payload of `cloudSync` / `adminCloudSync` */
export interface CloudSyncMessage {
    cloudUsername: string;
    cloudPassword: string;
    region: string;
    appType: string;
}

/** Answer of `getDeviceInfo` */
export interface DeviceInfo {
    devices: number;
    devicesConnected: number;
    devicesWithLocalKey: number;
    devicesWithSchema: number;
}

/** Number of devices and schemas found by a proxy or cloud sync */
export interface SyncResult {
    schemaCount: number;
    deviceCount: number;
}
