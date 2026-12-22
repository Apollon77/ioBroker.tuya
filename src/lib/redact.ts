/** Field names of secrets in device data, cloud answers, sendTo messages and IoT platform requests */
const SECRET_KEYS = new Set([
    'localKey',
    'local_key',
    'username',
    'cloudUsername',
    '_cloudUsername',
    'password',
    'cloudPassword',
    '_cloudPassword',
    'iotCloudAccessSecret',
    'client_id',
    'access_token',
    'token',
    'refresh_token',
    'sid',
    'appSessionId',
]);

/**
 * `JSON.stringify()` for log output: the values of secret fields (local keys, user names, passwords, access IDs,
 * tokens, session IDs) are replaced by `***` at any depth. Users post debug logs in public issues.
 *
 * @param value value to log
 */
export function stringifyRedacted(value: unknown): string {
    return JSON.stringify(value, (key: string, val: unknown) => (val && SECRET_KEYS.has(key) ? '***' : val));
}
