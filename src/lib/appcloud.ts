// must be loaded before @tuyapi/cloud: disables the retries of got that crash Node.js 24 (#760)
import './gotNoRetry';
import Cloud from '@tuyapi/cloud';

import type {
    CloudDeviceGroup,
    CloudDeviceGroupDp,
    CloudDeviceGroupRelations,
    CloudLocation,
    CloudLoginResult,
    CloudScene,
    CloudSchemaInfo,
    Dps,
    InfraredKeyData,
    InfraredRecord,
    TuyaDeviceData,
} from './types';

/** Called after every successful login, e.g. to store the new session */
export type LoginCallback = (cloudApi: Cloud, lastLoginResult: CloudLoginResult) => void;

interface ApiKeys {
    ttid: string;
    key: string;
    secret: string;
    secret2: string;
    certSign: string;
}

type RequestOptions = Parameters<Cloud['request']>[0];

/**
 * Client for the API of the Tuya mobile apps (Smart Life, Tuya Smart, Ledvance, Sylvania).
 *
 * Every request renews the session once if it is invalid; a failed renewal rejects. All other errors are swallowed
 * and the request resolves with `undefined` - the callers have always relied on this.
 */
export class AppCloud {
    public readonly cloudApi: Cloud;
    /** Locations of the account, set by the caller after `getLocationList()` */
    public groups: CloudLocation[] | undefined;
    public lastLoginResult: CloudLoginResult | undefined;

    private readonly username: string;
    private readonly password: string;
    private readonly loginCallback: LoginCallback | undefined;
    private readonly apiKeys: ApiKeys;
    private lastLoginErrored = false;

    public constructor(
        username: string,
        password: string,
        region: string,
        appType: string,
        appDeviceId?: string | null,
        appSessionId?: string | null,
        appRegion?: string | null,
        appEndpoint?: string | null,
        loginCallback?: LoginCallback,
    ) {
        this.username = username;
        this.password = password;
        this.loginCallback = loginCallback;

        if (appType === 'tuya_smart') {
            this.apiKeys = {
                ttid: 'tuya',
                key: '3fjrekuxank9eaej3gcx',
                certSign:
                    '93:21:9F:C2:73:E2:20:0F:4A:DE:E5:F7:19:1D:C6:56:BA:2A:2D:7B:2F:F5:D2:4C:D5:5C:4B:61:55:00:1E:40',
                secret2: 'vay9g59g9g99qf3rtqptmc3emhkanwkx',
                secret: 'aq7xvqcyqcnegvew793pqjmhv77rneqc',
            };
        } else if (appType === 'ledvance') {
            this.apiKeys = {
                ttid: 'sdk_tuya@fx3fvkvusmw45d7jn8xh',
                key: 'fx3fvkvusmw45d7jn8xh',
                secret: 'cgqx3ku34mh5qdesd7fcaru3gx7tyurr',
                secret2: 'armptsqyfpxa4ftvtc739ardncett3uy',
                certSign: 'A',
            };
        } else if (appType === 'sylvania') {
            this.apiKeys = {
                ttid: 'sdk_tuya@creq75hn4vdg5qvrgryp',
                key: 'creq75hn4vdg5qvrgryp',
                secret: 'wparh3scdv8dc7rrnuegaf9mqmn4snpk',
                secret2: 'ag4xcmp9rjttkj9yf9e8c3wfxry7yr44',
                certSign: 'A',
            };
        } else {
            this.apiKeys = {
                ttid: 'smart_life',
                key: 'ekmnwp9f5pnh3trdtpgy',
                secret: 'r3me7ghmxjevrvnpemwmhw3fxtacphyg',
                secret2: 'jfg5rs5kkmrj5mxahugvucrsvw43t48x',
                certSign:
                    '0F:C3:61:99:9C:C0:C3:5B:A8:AC:A5:7D:AA:55:93:A2:0C:F5:57:27:70:2E:A8:5A:D7:B3:22:89:49:F8:88:FE',
            };
        }

        // empty values are passed as undefined, so that @tuyapi/cloud generates/derives them
        this.cloudApi = new Cloud({
            key: this.apiKeys.key,
            secret: this.apiKeys.secret,
            secret2: this.apiKeys.secret2,
            certSign: this.apiKeys.certSign,
            apiEtVersion: '0.0.1',
            region: appRegion || region || 'EU',
            ttid: this.apiKeys.ttid,
            deviceID: appDeviceId || undefined,
            sid: appSessionId || undefined,
            endpoint: appEndpoint || undefined,
        });
    }

    public async login(autoReLogin?: boolean): Promise<string> {
        if (autoReLogin && this.lastLoginErrored) {
            throw new Error('Last login attempt failed. Please check the credentials');
        }
        try {
            const loginResult = (await this.cloudApi.loginEx({
                email: this.username,
                password: this.password,
                returnFullLoginResponse: true,
            })) as CloudLoginResult;
            this.lastLoginResult = loginResult;
            this.lastLoginErrored = false;
            if (typeof this.loginCallback === 'function') {
                this.loginCallback(this.cloudApi, this.lastLoginResult);
            }
            return loginResult.sid;
        } catch (e) {
            this.lastLoginErrored = true;
            throw e;
        }
    }

    /** Sends a request, renews the session once if it is invalid (rejects if that fails) and resolves with `undefined` on any other error */
    private async request<T>(options: RequestOptions, sessionRenewed = false): Promise<T | undefined> {
        try {
            return (await this.cloudApi.request(options)) as T;
        } catch (e) {
            if (e?.code === 'USER_SESSION_INVALID' && !sessionRenewed) {
                await this.login(true);
                return this.request<T>(options, true);
            }
        }
        return undefined;
    }

    public getTime(): Promise<unknown> {
        return this.cloudApi.request({ action: 'tuya.p.time.get' });
    }

    public getLocationList(): Promise<CloudLocation[] | undefined> {
        return this.request<CloudLocation[]>({
            action: 'tuya.m.location.list',
            version: '2.1',
        });
    }

    public getGroupDevices(groupId: number | string): Promise<TuyaDeviceData[] | undefined> {
        return this.request<TuyaDeviceData[]>({
            action: 'tuya.m.my.group.device.list',
            gid: groupId,
            version: '2.0',
        });
    }

    public getGroupDeviceGroups(groupId: number | string): Promise<CloudDeviceGroup[] | undefined> {
        return this.request<CloudDeviceGroup[]>({
            action: 'tuya.m.my.group.device.group.list',
            gid: groupId,
            version: '2.0',
        });
    }

    public getGroupDeviceGroupRelations(groupId: number | string): Promise<CloudDeviceGroupRelations | undefined> {
        return this.request<CloudDeviceGroupRelations>({
            action: 'tuya.m.my.group.device.relation.list',
            gid: groupId,
            version: '2.0',
        });
    }

    public getDeviceGroupData(
        groupId: number | string | undefined,
        deviceGroupId: string,
    ): Promise<CloudDeviceGroupDp[] | undefined> {
        return this.request<CloudDeviceGroupDp[]>({
            action: 's.m.dev.group.dp.get',
            gid: groupId,
            data: {
                devId: deviceGroupId,
                gwId: deviceGroupId,
                groupId: deviceGroupId,
            },
        });
    }

    public setDeviceGroupDps(groupId: number | string | undefined, deviceGroupId: string, dps: Dps): Promise<unknown> {
        return this.request<unknown>({
            action: 's.m.dev.group.dp.publish',
            gid: groupId,
            data: {
                groupId: deviceGroupId,
                dps,
            },
        });
    }

    public getGroupSchemas(groupId: number | string): Promise<CloudSchemaInfo[] | undefined> {
        return this.request<CloudSchemaInfo[]>({
            action: 'tuya.m.device.ref.info.my.list',
            gid: groupId,
            version: '2.0',
        });
    }

    public set(gid: number | string | undefined, devId: string, gwId: string, dps: Dps): Promise<unknown> {
        return this.request<unknown>({
            action: 'tuya.m.device.dp.publish',
            gid,
            data: {
                devId,
                gwId,
                dps,
            },
        });
    }

    public report(gid: number | string | undefined, devId: string, gwId: string, dps: Dps): Promise<unknown> {
        return this.request<unknown>({
            action: 'tuya.m.device.dp.report',
            version: '2.0',
            gid,
            data: {
                devId,
                gwId,
                dps: JSON.stringify(dps),
                dpsTime: Math.floor(Date.now() / 1000),
            },
        });
    }

    public getScenes(gid: number | string): Promise<CloudScene[] | undefined> {
        return this.request<CloudScene[]>({
            action: 'tuya.m.linkage.rule.query',
            version: '4.0',
            gid,
        });
    }

    public triggerScene(gid: number | string | undefined, ruleId: string): Promise<unknown> {
        return this.request<unknown>({
            action: 'tuya.m.linkage.rule.trigger',
            gid,
            data: {
                ruleId,
            },
        });
    }

    public getInfraredRecord(
        gid: number | string | undefined,
        devId: string,
        gwId: string,
        subDevId: string,
        vender: string,
    ): Promise<InfraredRecord | undefined> {
        return this.request<InfraredRecord>({
            gid,
            action: 'tuya.m.infrared.record.get',
            data: {
                devId,
                gwId,
                subDevId,
                vender,
            },
        });
    }

    public getInfraredKeydata(
        gid: number | string | undefined,
        devId: string,
        gwId: string,
        devTypeId: InfraredRecord['devTypeId'],
        vender: InfraredRecord['vender'],
        remoteId: InfraredRecord['remoteId'],
    ): Promise<InfraredKeyData | undefined> {
        return this.request<InfraredKeyData>({
            gid,
            version: '5.0',
            action: 'tuya.m.infrared.keydata.get',
            data: {
                devId,
                gwId,
                devTypeId,
                vender,
                remoteId,
            },
        });
    }

    public getMonthlyStats(gid: number | string, devId: string, dpId: string | number): Promise<unknown> {
        return this.request<unknown>({
            action: 'tuya.m.dp.stat.month.list',
            gid,
            data: {
                devId,
                gwId: devId,
                dpId,
                type: 'sum',
            },
        });
    }

    /**
     * @param gid group ID
     * @param devId device ID
     * @param dpId datapoint ID
     * @param startDay format new Date().toISOString().slice(0, 10).replace(/-/g, '');
     * @param endDay format new Date().toISOString().slice(0, 10).replace(/-/g, '');
     */
    public getDailyStats(
        gid: number | string,
        devId: string,
        dpId: string | number,
        startDay: string,
        endDay: string,
    ): Promise<unknown> {
        return this.request<unknown>({
            action: 'tuya.m.dp.stat.days.list',
            gid,
            data: {
                devId,
                gwId: devId,
                dpId,
                startDay,
                endDay,
                type: 'sum',
            },
        });
    }
}

/*

Other commands:
await cloudApi.request({action: 'tuya.m.device.sub.list', data: {devId: deviceId, gwId: deviceId , meshId: data.meshId}});

await cloudApi.request({action: 'tuya.m.infrared.record.get', data: {devId: deviceId, gwId: deviceId , subDevId: deviceId, vender: '3'}});

await cloudApi.request({gid: cloudDeviceGroups[deviceId], action: 'tuya.m.infrared.key.get', data: {devId: deviceId, gwId: deviceId , devTypeId: infraredRecord.devTypeId, vender: infraredRecord.vender}});

await appCloudApi.cloudApi.request({gid: cloudDeviceGroups[deviceId], action: 'tuya.m.infrared.device.extended.information', data: {devId: deviceId, gwId: data.meshId , devTypeId: 1, vender: infraredRecord.vender}});



a: tuya.m.device.dp.report
v: 2.0

AC On
postData {"devId":"bf8cb607dc76b538b1v56v","dps":"{\"101\":true,\"102\":\"0\",\"103\":19,\"104\":\"0\"}","dpsTime":"1667948434","gwId":"bf90851a27705b2de3rwll"}

AC Off
postData {"devId":"bf8cb607dc76b538b1v56v","dps":"{\"101\":false,\"102\":\"0\",\"103\":19,\"104\":\"0\"}","dpsTime":"1667948436","gwId":"bf90851a27705b2de3rwll"}




Szenen abrufen
gid 69557442
a tuya.m.linkage.rule.query
v 4.0

ohne postdata


result:
"result": [{
  "matchType": 1,
  "offGwSync": false,
  "outOfWork": 0,
  "ownerId": "69557442",
  "logicRule": false,
  "offGwSyncSuccess": false,
  "id": "RkETSgfkfRaAA7qv",

Szene ausführen
a tuya.m.linkage.rule.trigger
v 1.0

postData {"ruleId":"RkETSgfkfRaAA7qv"}


{
  "apis": [
    {
      "a": "tuya.m.my.group.device.relation.list",
      "et": "0.0.1",
      "v": "1.0" / "2.0"
    },
    {
      "a": "tuya.m.my.group.device.sort.list",
      "et": "0.0.1",
      "params": { "gid": "..." },
      "v": "1.0"
    },
    {
      "a": "tuya.m.my.group.device.list",
      "et": "0.0.1",
      "v": "1.0"
    },
    {
      "a": "tuya.m.my.group.mesh.list",
      "et": "0.0.1",
      "v": "1.0"
    },
    {
      "a": "tuya.m.device.sig.mesh.list",
      "et": "0.0.1",
      "v": "1.0"
    },
    {
      "a": "tuya.m.my.group.device.group.list",
      "et": "0.0.1",
      "v": "2.0"
    },
    {
      "a": "tuya.m.location.get",
      "et": "0.0.1",
      "params": { "gid": ... },
      "v": "2.0"
    },
    {
      "a": "tuya.m.device.ref.info.my.list",
      "et": "0.0.1",
      "params": { "zigbeeGroup": true },
      "v": "2.0" / "4.0"
    },
    {
      "a": "tuya.m.my.shared.device.list",
      "et": "0.0.1",
      "v": "1.0"
    },
    {
      "a": "tuya.m.my.shared.device.group.list",
      "et": "0.0.1",
      "v": "2.0"
    }
  ]
}
 */
