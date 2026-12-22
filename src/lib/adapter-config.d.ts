// Augments the globally declared ioBroker types with everything this adapter adds.
// Keep in sync with `native` in io-package.json and with admin/jsonConfig.json.
declare global {
    namespace ioBroker {
        interface AdapterConfig {
            /** Polling interval for locally connected devices in seconds (min. 10). The old admin stored it as string */
            pollingInterval: number;
            /** Polling interval via the Tuya app cloud in seconds (min. 60). The old admin stored it as string */
            cloudPollingInterval: number;
            /** Poll devices via the Tuya app cloud if they are not connected locally */
            cloudPollingWhenNotConnected: boolean;
            /** Port of the SSL proxy for the proxy synchronization */
            proxyPort: number;
            /** Port of the web server that offers the certificate of the proxy */
            proxyWebPort: number;
            /** Login of the Tuya mobile app account; empty if the credentials should not be stored */
            cloudUsername: string;
            /** Password of the Tuya mobile app account (encryptedNative) */
            cloudPassword: string;
            /** Only used by the admin dialog: if false, the credentials are not stored */
            storeCloudCredentials: boolean;
            /** Region of the Tuya mobile app account */
            region: 'EU' | 'AZ' | 'AY' | 'IN';
            /** Type of the mobile app */
            appType: 'smart_life' | 'tuya_smart' | 'ledvance' | 'sylvania';
            /** Device ID of the app cloud session, written by the adapter after a login */
            appDeviceId: string;
            /** Session ID of the app cloud, written by the adapter after a login */
            appSessionId: string;
            /** Region of the app cloud session, written by the adapter after a login */
            appRegion: string;
            /** Endpoint of the app cloud session, written by the adapter after a login */
            appEndpoint: string;
            /** Phone country code of the account, written by the adapter after a login (null if unknown) */
            appPhoneCode: string | null;
            /** Access ID of the Tuya IoT platform project (encryptedNative) */
            iotCloudAccessId: string;
            /** Access secret of the Tuya IoT platform project (encryptedNative) */
            iotCloudAccessSecret: string;
        }
    }
}

export {}; // needed, so that the file is treated as a module
