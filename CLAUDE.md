# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

`iobroker.tuya` is an ioBroker adapter for Tuya based Wi-Fi devices (Smart Life, Tuya Smart, Ledvance and Sylvania apps). It talks to the devices **locally** (tuyapi, UDP discovery on ports 6666/6667, TCP connection per device) and, if credentials are configured, uses the **Tuya app cloud** (`@tuyapi/cloud`) to fetch device lists, local keys, schemas, scenes and device groups, to poll and control devices that are not reachable locally, and optionally the **Tuya IoT platform MQTT** for real time updates of such devices.

TypeScript (CommonJS output). Sources live in `src/`, the published/runnable code is the compiled `build/` (`package.json` `main` is `build/main.js`). `build/` is gitignored — always run the build before starting the adapter or the integration tests.

## Commands

```bash
npm run build                             # tsc -p tsconfig.build.json  -> build/
npm run watch                             # same in watch mode
npm run check                             # type check only (tsconfig.json, noEmit)
npm run lint                              # eslint (@iobroker/eslint-config, flat config)
npx eslint -c eslint.config.mjs --fix src # autofix + prettier formatting

npm run test:package                      # validates package.json / io-package.json / admin JSON (fast)
npm run test:integration                  # starts a real js-controller + adapter instance, tests sendTo and the device manager
npx mocha test/integrationAdapter --exit --grep "getDeviceInfo"   # single test
npm run translate                         # fills missing translations from admin/i18n/en.json
npm run release-patch                     # @alcalzone/release-script, moves README changelog into io-package news
```

There is deliberately **no `prepare` script** — `npm ci`/`npm install` does not build. Run `npm run build` yourself after a fresh checkout and before starting the adapter or the tests. Because `build/` is neither committed nor built on install, `common.nogit` is `true` in `io-package.json`: the adapter can only be installed from npm, not from GitHub. The integration test requires that **no** js-controller is running on the machine, otherwise it aborts with "JS-Controller is already running!". All tests of one `suite()` share the harness and the running adapter, so a test that needs objects before the adapter starts gets its own suite. The test installation in `$TMPDIR/test-iobroker.tuya` keeps its database between runs, so a change of `common` in `io-package.json` reaches the instance object only after deleting that directory.

## Architecture

### Layout

| Path | Content |
| --- | --- |
| `src/main.ts` | the whole adapter: one `TuyaAdapter extends utils.Adapter` class |
| `src/lib/mapper.ts` | `SchemaMapper` (loads `lib/schema.json` on demand) and the conversion of a Tuya schema / of received data into state definitions |
| `src/lib/enhanced_logic.ts` | additional states calculated from datapoints (RGB/HSV colours, phase/AC/DC data, bitmaps, ...) |
| `src/lib/color_tools.ts` | RGB/HSL/HSV conversion for the enhanced colour states |
| `src/lib/appcloud.ts` | `AppCloud` - the Tuya app cloud client (login, locations, devices, schemas, scenes, groups, IR codes, set) |
| `src/lib/redact.ts` | `stringifyRedacted()` - `JSON.stringify()` for logs that masks local keys, credentials, tokens and session IDs |
| `src/lib/gotNoRetry.ts` | replaces the `got` 11 instance of `@tuyapi/cloud` by one without retries (its retries crash Node.js 24, #760); imported by `appcloud.ts` before `@tuyapi/cloud` |
| `src/lib/deviceManager.ts` | `TuyaDeviceManagement` - the device manager (`@iobroker/dm-utils`) |
| `src/lib/dpLabels.ts` | names of well known datapoint codes, enhanced states and bitmap bits for the device manager (English text = key in `admin/i18n`) |
| `src/lib/tuya/lib/tuyashopenapi.ts` | `TuyaSHOpenAPI` - Tuya IoT platform REST client, only used to get the MQTT access |
| `src/lib/tuya/lib/tuyamqttapi.ts` | `TuyaOpenMQ` - MQTT client of the Tuya IoT platform |
| `src/lib/tuya/util/countryutil.ts` | IoT platform endpoint by phone country code |
| `src/lib/types.ts` | shapes of device data, cloud responses, MQTT messages and sendTo payloads |
| `src/lib/adapter-config.d.ts` | augments `ioBroker.AdapterConfig` |
| `src/types/*.d.ts` | hand written typings for `@apollon/iobroker-tools`, `@tuyapi/cloud` and `tuyapi/lib/message-parser.js` (they ship none) |
| `lib/schema.json` | ~10000 known product schemas (runtime asset, published via `files`) |
| `admin/jsonConfig.json` | the configuration dialog |

`src/lib/adapter-config.d.ts` is hand-maintained and must be kept in sync with `native` in `io-package.json` **and** with `admin/jsonConfig.json` — nothing generates it.

`lib/schema.json` stays outside of `src/`/`build/`: `mapper.ts` resolves it as `join(__dirname, '..', '..', 'lib', 'schema.json')` (relative to `build/lib/`). The schemas need a lot of RAM, so they are loaded on demand and dropped again after the initialization and then every hour (`clearLoadedSchemas()`).

The rarely used modules (`appcloud`, the IoT platform clients, `qrcode`, `http-mitm-proxy`) are loaded lazily with a typed `require()` (`import type * as M from '…'` + `require('…') as typeof M`) to keep the start fast and the memory low.

### Device life cycle

- `onReady()` sets `storeCloudCredentials` once for installations of the old HTML admin that have stored credentials (this restarts the adapter), normalizes the config (the old HTML admin stored numbers as strings), then calls `initDevice()` for every existing device object (except `groups.*`), using its `native` as device data. When all are done, `initDone()` starts the UDP discovery, subscribes all states and — with stored cloud credentials — runs the cloud sync, scenes and device groups.
- `initDevice()` merges the new data into `knownDevices[id]` (deep `extend`), resolves the schema (`native.schema` from the device, else `lib/schema.json` / schemas learned from the cloud by product key), creates the objects and finally calls `connectDevice()`.
- `connectDevice()` creates the tuyapi device. Devices without IP wait for an encrypted UDP broadcast (`checkDiscoveredEncryptedDevices()`, tried with the default UDP key and the local key). A device without protocol version takes the version of a UDP broadcast stored for its IP (`takeVersionFromStoredBroadcast()`). A local key that tuyapi refuses (not 16 characters) only logs an error. Sub devices of gateways (`meshId`) have no own connection; their data comes via the parent with `cid`, mapped by `nodeToDeviceMap`.
- `pollDevice()` polls locally (`get`, or `refresh`/`set` for devices that answer `json obj data unvalid`). The local polling chain stops while the (parent) device is disconnected; its `connected` event starts it again for the device and its sub devices. Devices that are not connected locally are polled via the cloud (`updateValuesFromCloud()`, only with `cloudPollingWhenNotConnected`) or updated via MQTT.
- Writes go through `sendLocallyOrCloud()`: locally if connected, else via the app cloud.
- Values are converted by `valueHandler[stateId]` (scale, enum states, base64, half-degree datapoints) and fan out to the enhanced states via `enhancedValueHandler[stateId]` (`setDatapointValue()`).

### Where states are written

| ID | Source | Notes |
| --- | --- | --- |
| `tuya.<i>.<devId>` (device) | discovery / cloud / proxy | `native` is the merged device data (incl. `localKey`, `schema`, `dpCodes`, `infraRed`); `native.groudId` keeps its typo |
| `tuya.<i>.<devId>.<dpId>` | schema or received data | `common.scale` / `common.states` stay in `common` (that is how the objects always looked) |
| `tuya.<i>.<devId>.<dpId><postfix>` | `enhanced_logic.ts` | e.g. `-rgb`, phase / DC data, bitmap bits |
| `tuya.<i>.<devId>.online` / `.ip` / `.noLocalConnection` | `initDevice()` | only for real devices; writing `ip` reconnects to the new IP |
| `tuya.<i>.<devId>.meshParent` | `initDevice()` | only for sub devices |
| `tuya.<i>.<devId>.ir-<key>` / `.ir-learn` / `.ir-send` | infrared data from the cloud | IR remotes and IR gateways |
| `tuya.<i>.scenes.<id>` | `initScenes()` | buttons that trigger app scenes via the cloud |
| `tuya.<i>.groups.<id>` / `.groups.<id>.<dpId>` | `initDeviceGroups()` | app device groups, written via the cloud; the regular group polling is disabled |
| `tuya.<i>.info.connection` | `setConnected()` | true if at least one device is connected locally **or** the cloud MQTT / cloud polling is active |

Objects are created with `objectHelper` of `@apollon/iobroker-tools` (queue + `processObjectQueue()`); its `setOrUpdateObject()` shifts arguments (a non-array third argument is the value, a function value is the state change callback) and routes not acknowledged state changes to the registered callback (`onStateChange` → `objectHelper.handleStateChange`).

### Cloud

- **App cloud** (`AppCloud`): with stored credentials, `syncDevicesWithAppCloud()` logs in at every start. A new login writes `appDeviceId`, `appSessionId`, `appRegion`, `appEndpoint` and `appPhoneCode` into the instance object, which **restarts the adapter**; the next start reuses the session. `AppCloud.request()` relogins once on `USER_SESSION_INVALID`; all other errors resolve `undefined` and callers rely on that (the resulting `TypeError`s are caught at the same places as in the old JS code — `requireList()`, `requireCloudApi()`).
- **Cloud polling**: `updateValuesFromCloud()` polls the locations of devices that are not connected; after more than 10 errors it relogins once and gives up if that fails too.
- **IoT platform MQTT** (`connectMqtt()`): only with `iotCloudAccessId`/`iotCloudAccessSecret`. Messages update not connected devices and handle renames, deletions and new devices (`bizCode`). Cloud polling is skipped while MQTT messages arrive.
- New schemas learned from the cloud or the proxy are reported via the Sentry plugin (or logged if Sentry is off).

### Proxy synchronization (fallback)

`startProxy()` starts an SSL MITM proxy (`http-mitm-proxy`, 1.x exports `{ Proxy }`) on `proxyPort` and a web server for the CA certificate on `proxyWebPort`; certificates live in `<iobroker-data>/tuya_<i>/` and are recreated after 90 days. Responses of an old Tuya app (< 3.14) that contain `tuya.m.my.group.device.list` are fed into `catchProxyInfo()` — the same function that processes the cloud sync. The proxy stops itself after 10 minutes.

### Admin configuration

`admin/jsonConfig.json` (`common.adminUI.config = "json"`, admin >= 7.0.0), three tabs (local, cloud, proxy). Translations are the flat `admin/i18n/<lang>.json` files, selected by `"i18n": true`.

The dialog uses own commands, handled in `onMessage()` before the legacy ones:

- `adminGetDeviceInfo` (`textSendTo`) → translated `StatusInfo` text, read by the backend from `admin/i18n/<lang>.json`.
- `adminCloudSync` (button) → one time cloud sync. The ws connection of admin answers by itself after 30 s, so the adapter answers `cloudSyncRunning` after 25 s and the sync goes on in the background.
- `adminStartProxy` (`imageSendTo`) → starts the proxy and answers with the QR code (data URL) of the certificate, or an empty string if the QR code cannot be created.
- `adminGetProxyResult` (button) → answers at once with the proxy result or an error key, and stops the proxy 10 s after a result.
- `adminStopProxy` (button).

The legacy commands `startProxy`, `cloudSync`, `stopProxy`, `getProxyResult`, `getDeviceInfo` of the old HTML dialog are kept with unchanged answers (`{ result, error }`).

Credentials: `cloudUsername`/`cloudPassword` are only stored if `storeCloudCredentials` is checked; otherwise the dialog shows the not stored fields `_cloudUsername`/`_cloudPassword` (attributes starting with `_` are not saved) and `onChange.calculateFunc` moves the values between both pairs. The hidden `app*` session fields are reset by `onChange.calculateFunc` when the credentials change or `_reInitializeAppData` is checked — this mirrors the `save()` of the old HTML dialog, so the **schema order** of these items matters (`_cloud*` before `cloud*` before `app*`). `cloudPassword`, `iotCloudAccessId` and `iotCloudAccessSecret` are in `encryptedNative`/`protectedNative` — do not add `"encrypted": true` in the dialog.

### Device manager

`TuyaDeviceManagement` (`src/lib/deviceManager.ts`, `common.supportedMessages.deviceManager`) answers the `dm:*` messages; `onMessage()` ignores them. It is created in the constructor, `init()` (translations) runs at the start of `onReady()` because `I18n.init()` reads the system language from the objects. The texts are keys of `admin/i18n/<lang>.json` (`I18n` of adapter-core with root `admin/`).

- Cards: one per device (`tuya.<i>.<devId>`), device group (`groups.<id>`) and scene (`scenes.<id>`), built from the objects of the instance. Datapoints are recognized by `native.code` of their state object (switches, brightness sliders, indicators for power/voltage/current/energy/temperature/humidity, battery); energy meters without `cur_*` use the enhanced `<phase_a>-power/-voltage/-current` states. All `stateId`s are full IDs (the GUI subscribes them).
- Controls, scene buttons and the details panel write the states **not acknowledged**, so the existing `objectHelper` callbacks do the work (local/cloud write, scene trigger, `noLocalConnection`).
- Controls of dm-utils cannot ask for a confirmation. The switches of energy meters / circuit breakers (`CIRCUIT_CODES`) are therefore an indicator with `actionId` plus an action that calls `context.showConfirmation()`. In the details, `confirm` works for the `switch` and `button` controls of state items (used for those switches and for `RESET_CODE` datapoints, shown as buttons).
- Everything else goes through the public methods of the adapter listed in `TuyaDeviceManagerAdapter` (`getDeviceConnectionInfo`, `reconnectDevice`, `readDeviceValues`, `setDeviceConnection`, `removeDevice`, `syncWithAppCloud`, `hasAppCloud`, `hasCloudCredentials`).
- `removeDevice()` also deletes the sub devices of a gateway (from `knownDevices` and from the objects) and the stored UDP broadcast of the IP, so an encrypted device is created again by its next broadcast. It keeps the `knownDevices` entry (stopped, `noLocalConnection`, empty `dpIdList`): the event handlers of the tuyapi device still use it. It also clears the cache of `objectHelper.adapterObjects`, else a device created again (UDP broadcast, cloud sync) would not get its objects.
- No rename action: the names come from the cloud sync.

### Misc conventions

- Objects that may contain secrets (device data, cloud answers, sendTo messages) are logged with `stringifyRedacted()`, never with `JSON.stringify()`.
- The connection settings of the device manager never send the local key to the browser: an empty key field keeps the stored key, a new key must have 16 characters.
- Always use `this.setTimeout` / `this.setInterval` / `this.delay` (adapter-core, auto-cleared on unload), never the globals. The only exception is the 3 s delayed `callback` in `onUnload()`: adapter-core refuses timers while unloading.
- `TuyaOpenMQ` gets `this.delay` injected for its 2 h reconnect loop.
- The UDP discovery ports 6666/6667 are reported to js-controller 8 (`reportUsedUdpPort()`, `common.declareUsedResources`); if a port is in use, `logUdpPortHolder()` asks the host who holds it; the proxy ports are not, the proxy only runs for some minutes.
- `connected` is a property of the adapter class — the state of `info.connection` is kept in `connectionState`.
- `main.ts` exports a factory when required (compact mode) and self-starts when run directly.
- Intentional legacy quirks are commented in the code (e.g. device states of devices without schema are read-only, `getEnhancedLogic()` compares the datapoint ID strictly, logging of `[object Object]` for multiple dps).

## Release flow

Changelog lives in `README.md` under the `### **WORK IN PROGRESS**` placeholder; `release-script` (config in `.releaseconfig.json`, plugins `iobroker` and `license`) moves it into `io-package.json` `common.news`. CI (`.github/workflows/test-and-release.yml`) uses `ioBroker/testing-action-check@v2` (type check, lint, `test:package`), `ioBroker/testing-action-adapter@v1` (build + adapter tests on Node 22/24/26 × Linux/Windows/macOS) and `ioBroker/testing-action-deploy@v1` (build, npm publish, GitHub release, Sentry) for `v*` tags.
