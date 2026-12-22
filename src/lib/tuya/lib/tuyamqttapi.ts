import { createDecipheriv, randomUUID } from 'node:crypto';

import CryptoJS from 'crypto-js';
import { connect, type MqttClient } from 'mqtt';

import { stringifyRedacted } from '../../redact';
import type { OpenApiLogger, OpenApiResponse, TuyaSHOpenAPI } from './tuyashopenapi';

const LINK_ID = randomUUID();
const GCM_TAG_LENGTH = 16;

/** Access data for the MQTT broker of the Tuya IoT platform */
interface MqConfig {
    url: string;
    client_id: string;
    username: string;
    password: string;
    expire_time: number;
    source_topic: {
        device: string;
    };
    sink_topic: unknown;
}

/** Decrypted MQTT message, see `MqttMessage` in ../../types.ts */
export type OpenMqMessageData = Record<string, unknown> & { t?: number };

export type OpenMqMessageListener = (message: OpenMqMessageData) => void | Promise<void>;

/** MQTT client of the Tuya IoT platform for real time updates of the devices */
export class TuyaOpenMQ {
    private readonly type: string;
    private readonly api: TuyaSHOpenAPI;
    private readonly message_listeners = new Set<OpenMqMessageListener>();
    private readonly debuglog: OpenApiLogger;
    /** Waits the given time; provided by the adapter, so that the wait ends with the adapter */
    private readonly delay: (ms: number) => Promise<void>;
    private client: MqttClient | null = null;
    private running = false;
    private deviceTopic: string | undefined;

    public constructor(api: TuyaSHOpenAPI, type: string, log: OpenApiLogger, delay: (ms: number) => Promise<void>) {
        this.type = type;
        this.api = api;
        this.debuglog = log;
        this.delay = delay;
    }

    public start(): void {
        this.running = true;
        void this._loop_start();
    }

    public stop(): void {
        this.running = false;
        if (this.client) {
            this.client.end();
        }
    }

    private async _loop_start(): Promise<void> {
        while (this.running) {
            let res: OpenApiResponse<MqConfig> | undefined;

            try {
                res = await this._getMQConfig('mqtt');
            } catch {
                // ignore error, handled next lines
            }
            if (!res?.success) {
                this.stop();
                break;
            }

            const mqConfig = res.result;
            const { url, client_id, username, password, expire_time, source_topic } = mqConfig;
            this.deviceTopic = source_topic.device;
            this.debuglog.log(`TuyaOpenMQ connecting: ${url}`);
            const client = connect(url, {
                clientId: client_id,
                username: username,
                password: password,
            });

            client.on('connect', () => this._onConnect());
            client.on('error', err => this._onError(err));
            client.on('end', () => this._onEnd());
            client.on('message', (topic, payload) => this._onMessage(client, mqConfig, topic, payload));
            client.subscribe(this.deviceTopic);

            if (this.client) {
                this.client.end();
            }
            this.client = client;

            // reconnect every 2 hours required
            await this.delay((expire_time - 60) * 1000);
        }
    }

    private _getMQConfig(linkType: string): Promise<OpenApiResponse<MqConfig> | undefined> {
        return this.api.post<MqConfig>('/v1.0/iot-03/open-hub/access-config', {
            uid: this.api.tokenInfo.uid,
            link_id: LINK_ID,
            link_type: linkType,
            topics: 'device',
            msg_encrypted_version: this.type,
        });
    }

    private _onConnect(): void {
        this.debuglog.log('TuyaOpenMQ connected');
    }

    private _onError(err: Error): void {
        this.debuglog.log('TuyaOpenMQ error:', err);
    }

    private _onEnd(): void {
        this.debuglog.log('TuyaOpenMQ end');
    }

    private _onMessage(_client: MqttClient, mqConfig: MqConfig, topic: string, payload: Buffer): void {
        const message = JSON.parse(payload.toString()) as { data: string | OpenMqMessageData; t: number };
        message.data = JSON.parse(
            this.type === '2.0'
                ? this._decodeMQMessage(message.data as string, mqConfig.password, message.t)
                : this._decodeMQMessage_1_0(message.data as string, mqConfig.password),
        ) as OpenMqMessageData;
        this.debuglog.log(`TuyaOpenMQ onMessage: topic = ${topic}, message = ${stringifyRedacted(message)}`);
        if (message.data && message.data.t === undefined) {
            message.data.t = message.t;
        }
        const data = message.data;
        this.message_listeners.forEach(listener => {
            if (this.deviceTopic === topic) {
                void listener(data);
            }
        });
    }

    // 1.0
    private _decodeMQMessage_1_0(b64msg: string, password: string): string {
        password = password.substring(8, 24);
        const msg = CryptoJS.AES.decrypt(b64msg, CryptoJS.enc.Utf8.parse(password), {
            mode: CryptoJS.mode.ECB,
            padding: CryptoJS.pad.Pkcs7,
        }).toString(CryptoJS.enc.Utf8);
        return msg;
    }

    private _decodeMQMessage(data: string, password: string, t: number): string {
        // Base64 decoding generates Buffers
        const tmpbuffer = Buffer.from(data, 'base64');
        const key = password.substring(8, 24).toString();
        //get iv_length & iv_buffer
        const iv_length = tmpbuffer.readUIntBE(0, 4);
        const iv_buffer = tmpbuffer.subarray(4, iv_length + 4);
        //Removes the IV bits of the head and 16 bits of the tail tags
        const data_buffer = tmpbuffer.subarray(iv_length + 4, tmpbuffer.length - GCM_TAG_LENGTH);
        const cipher = createDecipheriv('aes-128-gcm', key, iv_buffer);
        //setAuthTag buffer
        cipher.setAuthTag(tmpbuffer.subarray(tmpbuffer.length - GCM_TAG_LENGTH, tmpbuffer.length));
        //setAAD buffer
        const buf = Buffer.allocUnsafe(6);
        buf.writeUIntBE(t, 0, 6);
        cipher.setAAD(buf);

        const msg = cipher.update(data_buffer);
        return msg.toString('utf8');
    }

    public addMessageListener(listener: OpenMqMessageListener): void {
        this.message_listeners.add(listener);
    }

    public removeMessageListener(listener: OpenMqMessageListener): void {
        this.message_listeners.delete(listener);
    }
}
