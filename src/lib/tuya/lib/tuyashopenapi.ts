import { randomUUID } from 'node:crypto';

import axios, { type Method } from 'axios';
import Crypto from 'crypto-js';

import { stringifyRedacted } from '../../redact';
import { CountryUtil } from '../util/countryutil';

const nonce = randomUUID();

/** Receives the debug output of the API */
export interface OpenApiLogger {
    log: (message: unknown, ...args: unknown[]) => void;
}

/** Response of the Tuya IoT platform */
export interface OpenApiResponse<T = unknown> {
    success: boolean;
    result: T;
    code?: number;
    msg?: string;
    t?: number;
}

interface TokenInfo {
    access_token: string;
    refresh_token: string;
    uid: string;
    expire: number;
}

interface LoginResult {
    access_token: string;
    refresh_token: string;
    uid: string;
    expire_time: number;
    platform_url?: string;
}

interface OpenApiDevice {
    id: string;
    [key: string]: unknown;
}

interface OpenApiDeviceFunctions {
    devices: string[];
    [key: string]: unknown;
}

type Params = Record<string, string | number | boolean> | null;

/** Client for the Smart Home PaaS API of the Tuya IoT platform (only used to get the MQTT access) */
export class TuyaSHOpenAPI {
    public tokenInfo: TokenInfo;

    private readonly countryCode: string | number;
    private endpoint: string;
    private readonly access_id: string;
    private readonly access_key: string;
    private readonly lang: string;
    private readonly username: string;
    private readonly password: string;
    private readonly appSchema: string;
    private readonly log: OpenApiLogger;

    public constructor(
        accessId: string,
        accessKey: string,
        username: string,
        password: string,
        countryCode: string | number,
        appSchema: string,
        log: OpenApiLogger,
        lang = 'en',
    ) {
        this.countryCode = countryCode;
        this.endpoint = this.countryCode
            ? new CountryUtil().getEndPointWithCountryCode(this.countryCode)
            : 'https://openapi.tuyaus.com';
        this.access_id = accessId;
        this.access_key = accessKey;
        this.lang = lang;
        this.username = username;
        this.password = password;

        this.appSchema = appSchema;
        this.log = log;

        this.tokenInfo = {
            access_token: '',
            refresh_token: '',
            uid: '',
            expire: 0,
        };
    }

    public async _refreshAccessTokenIfNeed(path: string): Promise<void> {
        if (path.startsWith('/v1.0/iot-01/associated-users/actions/authorized-login')) {
            return;
        }

        if (this.tokenInfo.expire - 60 * 1000 > new Date().getTime()) {
            return;
        }

        this.tokenInfo.access_token = '';
        const md5pwd = Crypto.MD5(this.password).toString();
        const res = await this.post<LoginResult>(`/v1.0/iot-01/associated-users/actions/authorized-login`, {
            country_code: this.countryCode,
            username: this.username,
            password: md5pwd,
            schema: this.appSchema,
        });
        if (!res?.result) {
            // before, this ended in "Cannot destructure property 'access_token' of 'res.result'" (#766, #760)
            const reason = res ? `${res.msg || 'no result'}${res.code ? ` (code ${res.code})` : ''}` : 'no answer';
            throw new Error(
                `Login at the Tuya IoT platform failed: ${reason}. ${
                    res?.code === 1004
                        ? 'Please check the app type, the username and the password of the app account that is linked to the IoT platform project.'
                        : 'Please check the Access-ID/Access-Secret and the account linked to the IoT platform project.'
                }`,
            );
        }
        const { access_token, refresh_token, uid, expire_time, platform_url } = res.result;
        this.endpoint = platform_url ? platform_url : this.endpoint;
        this.tokenInfo = {
            access_token: access_token,
            refresh_token: refresh_token,
            uid: uid,
            expire: expire_time * 1000 + new Date().getTime(),
        };
    }

    // Gets the list of devices under the associated user
    public async getDevices(): Promise<OpenApiDevice[]> {
        const res = await this.get<{ devices: OpenApiDevice[] }>(`/v1.0/iot-01/associated-users/devices`, {
            size: 100,
        });

        const tempIds: string[] = [];
        for (let i = 0; i < res!.result.devices.length; i++) {
            tempIds.push(res!.result.devices[i].id);
        }
        const deviceIds = this._refactoringIdsGroup(tempIds, 20);
        const devicesFunctions: OpenApiDeviceFunctions[] = [];
        for (const ids of deviceIds) {
            const functions = await this.getDevicesFunctions(ids);
            devicesFunctions.push(...functions);
        }
        let devices: OpenApiDevice[] = [];
        if (devicesFunctions) {
            for (let i = 0; i < res!.result.devices.length; i++) {
                devices.push(
                    Object.assign(
                        {},
                        res!.result.devices[i],
                        devicesFunctions.find(j => j.devices[0] === res!.result.devices[i].id),
                    ),
                );
            }
        } else {
            devices = res!.result.devices;
        }

        return devices;
    }

    private _refactoringIdsGroup<T>(array: T[], subGroupLength: number): T[][] {
        let index = 0;
        const newArray: T[][] = [];
        while (index < array.length) {
            newArray.push(array.slice(index, (index += subGroupLength)));
        }
        return newArray;
    }

    // single device gets the instruction set
    public async getDeviceFunctions(deviceID: string): Promise<unknown> {
        const res = await this.get(`/v1.0/devices/${deviceID}/functions`);
        return res!.result;
    }

    // Batch access to device instruction sets
    public async getDevicesFunctions(devIds: string[] = []): Promise<OpenApiDeviceFunctions[]> {
        const res = await this.get<OpenApiDeviceFunctions[]>(`/v1.0/devices/functions`, {
            device_ids: devIds.join(','),
        });
        return res!.result;
    }

    // Get individual device details
    public async getDeviceInfo(deviceID: string): Promise<unknown> {
        const res = await this.get(`/v1.0/devices/${deviceID}`);
        return res!.result;
    }

    // Batch access to device details
    public async getDeviceListInfo(devIds: string[] = []): Promise<unknown[]> {
        if (devIds.length === 0) {
            return [];
        }
        const res = await this.get<{ list: unknown[] }>(`/v1.0/devices`, { device_ids: devIds.join(',') });
        return res!.result.list;
    }

    // Gets the individual device state
    public async getDeviceStatus(deviceID: string): Promise<unknown> {
        const res = await this.get(`/v1.0/devices/${deviceID}/status`);
        return res!.result;
    }

    // Remove the device based on the device ID
    public async removeDevice(deviceID: string): Promise<unknown> {
        const res = await this.delete(`/v1.0/devices/${deviceID}`);
        return res!.result;
    }

    // sendCommand
    public async sendCommand(deviceID: string, params: Record<string, unknown>): Promise<unknown> {
        const res = await this.post(`/v1.0/devices/${deviceID}/commands`, params);
        return res!.result;
    }

    /** Resolves with `undefined` if the access token cannot be refreshed */
    public async request<T = unknown>(
        method: Method,
        path: string,
        params: Params = null,
        body: Record<string, unknown> | null = null,
    ): Promise<OpenApiResponse<T> | undefined> {
        try {
            await this._refreshAccessTokenIfNeed(path);
        } catch (e) {
            this.log.log(e);
            this.log.log(`Attention⚠️ ⚠️ ⚠️ ! You get an error!`);
            // this.log.log('Please confirm that the Access ID and Access Secret of the Smart Home PaaS project you are using were created after May 25, 2021.')
            // this.log.log('Please linked devices by using Tuya Smart or Smart Life app in your cloud project.')
            return;
        }

        const now = new Date().getTime();
        const access_token = this.tokenInfo.access_token || '';
        const stringToSign = this._getStringToSign(method, path, params, body);
        const headers = {
            t: `${now}`,
            client_id: this.access_id,
            nonce: nonce,
            'Signature-Headers': 'client_id',
            sign: this._getSign(this.access_id, this.access_key, access_token, now, stringToSign),
            sign_method: 'HMAC-SHA256',
            access_token: access_token,
            lang: this.lang,
            dev_lang: 'javascript',
            dev_channel: 'homebridge',
            devVersion: '1.5.0',
        };
        this.log.log(
            `TuyaOpenAPI request: method = ${method}, endpoint = ${this.endpoint}, path = ${path}, params = ${stringifyRedacted(params)}, body = ${stringifyRedacted(body)}, headers = ${stringifyRedacted(headers)}`,
        );

        const res = await axios<OpenApiResponse<T>>({
            baseURL: this.endpoint,
            url: path,
            method: method,
            headers: headers,
            params: params,
            data: body,
        });

        this.log.log(`TuyaOpenAPI response: ${stringifyRedacted(res.data)} path = ${path}`);
        return res.data;
    }

    public get<T = unknown>(path: string, params?: Params): Promise<OpenApiResponse<T> | undefined> {
        return this.request<T>('get', path, params, null);
    }

    public post<T = unknown>(path: string, params?: Record<string, unknown>): Promise<OpenApiResponse<T> | undefined> {
        return this.request<T>('post', path, null, params);
    }

    public delete<T = unknown>(path: string, params?: Params): Promise<OpenApiResponse<T> | undefined> {
        return this.request<T>('delete', path, params, null);
    }

    private _getSign(
        access_id: string,
        access_key: string,
        access_token = '',
        timestamp = 0,
        stringToSign: string,
    ): string {
        const message = `${access_id}${access_token}${timestamp}${nonce}${stringToSign}`;
        const hash = Crypto.HmacSHA256(message, access_key);
        const sign = hash.toString().toUpperCase();
        return sign;
    }

    private _getStringToSign(
        method: string,
        path: string,
        params: Params,
        body: Record<string, unknown> | null,
    ): string {
        const httpMethod = method.toUpperCase();
        let bodyStream;
        if (body) {
            bodyStream = JSON.stringify(body);
        } else {
            bodyStream = '';
        }

        const contentSHA256 = Crypto.SHA256(bodyStream);
        const headers = `client_id:${this.access_id}\n`;
        const url = this._getSignUrl(path, params);
        const result = `${httpMethod}\n${contentSHA256.toString()}\n${headers}\n${url}`;
        return result;
    }

    private _getSignUrl(path: string, obj: Params): string {
        if (!obj) {
            return path;
        }
        let url = '';
        for (const i in obj) {
            url += `&${i}=${obj[i]}`;
        }
        return `${path}?${url.substring(1)}`;
    }
}
