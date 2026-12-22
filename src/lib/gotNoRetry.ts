/**
 * `@tuyapi/cloud` uses got 11. When a request fails (e.g. a short internet or DNS outage) and got retries it
 * internally, Node.js 24 ends the process: an unhandled rejection ("The `onCancel` handler was attached after the
 * promise settled") followed by an uncaught `RequestError`. With a lasting outage the instance runs into the restart
 * loop detection of js-controller and stays stopped (#760).
 *
 * got 11 is not maintained anymore and got >= 12 is ESM only, so it cannot be updated in `@tuyapi/cloud`. Instead,
 * the got instance that `@tuyapi/cloud` loads is replaced by one without retries. The errors are then thrown normally
 * and handled by `AppCloud.request()`.
 *
 * This module must be loaded before `@tuyapi/cloud`.
 *
 * Thanks to `@ticaki` for finding the cause (PR #772).
 */
interface GotModule {
    extend(options: { retry: { limit: number } }): unknown;
}

const gotPath = require.resolve('got', { paths: [require.resolve('@tuyapi/cloud')] });
const got = require(gotPath) as GotModule;
const cached = require.cache[gotPath];
if (cached) {
    cached.exports = got.extend({ retry: { limit: 0 } });
}

export {};
