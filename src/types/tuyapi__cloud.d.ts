// Typings for the parts of @tuyapi/cloud that this adapter uses. The package ships no type definitions.
declare module '@tuyapi/cloud' {
    interface TuyaCloudOptions {
        key: string;
        secret: string;
        secret2?: string;
        certSign?: string;
        apiEtVersion?: string;
        region?: string;
        ttid?: string;
        deviceID?: string;
        sid?: string;
        endpoint?: string;
    }

    interface TuyaCloudRequestOptions {
        action: string;
        data?: Record<string, unknown>;
        gid?: string | number;
        version?: string;
        requiresSID?: boolean;
    }

    interface TuyaCloudLoginOptions {
        email: string;
        password: string;
        returnFullLoginResponse?: boolean;
    }

    class TuyaCloud {
        constructor(options: TuyaCloudOptions);

        deviceID: string;
        region: string;
        endpoint: string;
        sid?: string;

        /** Resolves with the `result` of the API response, rejects with an `Error` with `code` if `success` is false */
        request(options: TuyaCloudRequestOptions): Promise<unknown>;
        /** Resolves with the session ID, or with the whole login response if `returnFullLoginResponse` is set */
        loginEx(options: TuyaCloudLoginOptions): Promise<unknown>;
    }

    export = TuyaCloud;
}
