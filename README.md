![Logo](admin/tuya.png)
# ioBroker.tuya

![Number of Installations](http://iobroker.live/badges/tuya-installed.svg)
![Number of Installations](http://iobroker.live/badges/tuya-stable.svg)
[![NPM version](http://img.shields.io/npm/v/iobroker.tuya.svg)](https://www.npmjs.com/package/iobroker.tuya)

![Test and Release](https://github.com/Apollon77/iobroker.tuya/workflows/Test%20and%20Release/badge.svg)
[![Translation status](https://weblate.iobroker.net/widgets/adapters/-/tuya/svg-badge.svg)](https://weblate.iobroker.net/engage/adapters/?utm_source=widget)
[![Downloads](https://img.shields.io/npm/dm/iobroker.tuya.svg)](https://www.npmjs.com/package/iobroker.tuya)

**This adapter uses Sentry libraries to automatically report exceptions and code errors to the developers.** For more details and for information how to disable the error reporting see [Sentry-Plugin Documentation](https://github.com/ioBroker/plugin-sentry#plugin-sentry)! Sentry reporting is used starting with js-controller 3.0.

ioBroker adapter to connect to several small and cheap Wifi devices that care connected to the Tuya Cloud and mostly use the Smartlife App/Alexa-Skill. The adapter supports reading real time status updates and controlling of those devices once synced with the respective mobile phone app.

Beside devices usable with the Smart Live App or Tuya App.

The adapter locally connects to all devices that are "always in wifi". Devices that only come online when there is an event, send their data and go offline again (mostly **battery powered devices**) are only supported using the Tuya IoT Platform MQTT connection (see below).

One adapter instance can locally discover and connect to all devices in a network that routes UDP packages! For Docker environments this requires additional actions and potentially Macvlan or similar!

**Note: Only one instance of this adapter can run on one host because of the used network ports.**

## Disclaimer
**All product and company names or logos are trademarks™ or registered® trademarks of their respective holders. Use of them does not imply any affiliation with or endorsement by them or any associated subsidiaries! This personal project is maintained in spare time and has no business goal.**
**TUYA is a trademark of Tuya Global Inc.**

## Functionality: Local-only vs Cloud Supported Features

This adapter can, if wanted, mostly work without the Tuya Cloud. 

If this is wanted a one time synchronization with the Tuya Cloud App Account is needed as soon as new devices are added. This can be done be entering the cloud credentials in the adapter config and clock the "synchronize one time" button. It is not needed to store the cloud credentials!

**Note: When the App Sync is done it might be that the Tuya Mobile app informs about a login from an Android device into the Tuya Account. This is from the Adapter!**

The adapter then will listen for local UDP messages to find the local IPs of the devices and establish a local connection. This is only possible when the Tuya App is NOT open on any device because most devices only allow one local connection.

If you decide to store your Tuya App Login Credentials (Smart Life App or Tuya Smart App) in the adapter configuration then the devices are updated with each adapter start automatically. Additionally the states of devices that are not connected locally can be polled and controlled via the Tuya Cloud.

To support real time updates of devices that are not connected locally, and also e.g. battery based devices, you can additionally register yourself an Account on the Tuya IoT Platform and Link your App Account and use a Cloud-MQTT connection. To register yourself an Account on the Tuya IoT Platform please follow the instructions on [Tuya IoT Platform](https://developer.tuya.com/en/docs/iot/Platform_Configuration_smarthome?id=Kamcgamwoevrx).
**Note: The IoT Platform Account is only active for some time and needs to be extended monthly afterwards!**

If you use the Tuya IoT Platform and get the message in log like "Use app cloud polling because last MQTT update was 29 hours ago. Please check your Tuya IoT Cloud status that no service is expired." then this means that there were no MQTT messages in the last time and so most likely the iot Core Service has expired. Login to the Tuya IoT Platform and check the status of the iot Core Service. If it is expired then renew it (possible monthly directly or up to 6 months with a manual review process by Tuya staff.
Direct Link: https://eu.iot.tuya.com/cloud/products?productType=all

With this featureset you can choose between all available options and work with or (beside the one time syncs) without the Tuya Cloud systems. You decide.

The "former" App-Proxy-Sync is still available in the Adapter Config but not recommended anymore. It is much easier to do the new One Time Cloud Sync.

### If UDP discovery do not work
If the devices are not correctly detected via their UDP packages you can set the IP manually by setting the ip state of the device to the correct IP.
The former alternative is to edit the device object. See https://github.com/Apollon77/ioBroker.tuya/issues/221#issuecomment-702392636

### Note for Battery powered devices
As already told above Battery powered devices are not supported by this adapter when using only local connections! The reason is that they are not online all the time to save power. Whenever they get a signal, they go online, send the update to the the Tuya cloud servers and go offline again. They do not emit any UDP packages or are online long enough so that the adapter could connect to them.

By using the Tuya App Cloud feature data can be polled, but this might be still not enough for door/window/presence detectors. They should work only with the Tuya IoT Platform MQTT connection.

## Proxy-Sync (Fallback): Compatible Mobile Apps and versions
The currently versions of the Tuya Smart and also Smartlife App are **no longer compatible** with the way the adapter works because Tuya encrypted all traffic that the adapter could sniff. For now still some older versions of the Apps work ...

* Smartlife App <3.14, best 3.12.6!!
* Tuya Smart App <3.14, best 3.12.x
* STL Smart Home App 1.1.1 (last dated Sept 2019)
* Ucomen Home App (??)

**Important Note for iOS Users:** The Proxy approach described here is not working anymore. As soon as you have Smart Life App version 3.10 or higher the communication from App is no longer visible to the proxy. But it still works with all Android App versions, so the best approach is an Androis Emulator as roughly described at https://forum.iobroker.net/topic/23431/aufruf-tuya-adapter-tests-verschl%C3%BCsselte-ger%C3%A4te/19

To do this first of all you need to add a custom Root-Certificate on your mobile device.
When you click "Start Proxy" in the adapter instance configuration the certificate is created for your system and shows a QR-Code to the download location. Ideally scan the QR Code with your mobile device and follow the process to add and trust this Root-Certificate.
If the QR code location is not reachable (may happen when use Docker or such) then open the "Proxy Web Info Port" in your browser and click on "Root-CA" in the navigation and you can download the CA File too.

Now make sure to close/kill the respective Tuya smart app.
After that add the Proxy-Port and the ioBroker host as "Manual" Proxy for your WLAN connection on your mobile phone.

Now open the respective Tuya Smart App and/or reload.

The Admin configuration will show a success message if the relevant data packet was received and will then turn the proxy off 10 seconds later. You can now remove the proxy from your phone and also untrust the certificate.

Directly after this the objects should be updated with more meaningful names and receive live updates from then on automatically and should be able to communicate.

The sync is only needed initially or after you added new devices to your App.

Some images for some mobile OS can be found at the [Proxy-Page](PROXY.md).

## Devices that do not deliver up-to-date data
We discovered some devices - most likely devices with power/current states - that can have the effect that they only show up-to-date values when the mobile app is connected to them. When the app is closed they stay on the old values.

These devices currently only work via "polling interval" in most cases. They do not deliver up-to-date values by themself. You can try to work around that by using the iot platform from Tuya and enable the MQTT option.

Some of these devices also do not deliver up-to-date values when using polling. If you got such a device it could be that the device needs to be polled differently. This can be configured manually.Please do the following:
* Stop the tuya instance
* Use Admin on "Objects" tab and find the object with type "device" of the affected device. In this line in Admin Objects view click the pencil icon.
* In the JSON view of the object you see a "native" section. Add a new json key inside this native section:
```json
"native": {
    "useRefreshToGet": true,
    ...
}
```
* Save the object and restart the adapter and check if the values are updated now.

## Infrared Gateway features
There are different types of IR devices in the object tree

### The IR Gateway/Sender Devices
This is the real device you have as Hardware. This device is used by sub devices defined in the mobile App (see below) and can be used to learn and send custom IR codes.

The "ir-learn" state in this device is a Trigger which can be used to learn IR codes. The learned code is then received in the "202" state as base64 encoded Data.

The "ir-send" state can be used to send a base64 encoded IR code to the device. This can be used to send the learned code from the "ir-learn" state.

**This way to control only works on the "main IR device".**

### The IR Sub Devices
The IR sub devices have a lot of "ir-*" states wich are all buttons to trigger the respective Button/IR code. The ir states should match the layout of the buttons in the mobile App.

Some devices have combi-states like "M0_T20_S3" (found by a Daikin Air conditioner) which means Mode 0, Temperature 20 and (Fan)-Speed 3. In fact you need to choose the right button. Until now we did not found a generic/automated way to find out which button is which.
The mobile App itself also tries to remember these settings, so as soon you trigger anything with the adapter (or the real ir controller of the device) the information from the App is outdated.

## Scenes features
When the app cloud credentials are entered and stored then the adapter also reads out the scenes from the app and creates them as objects in the adapter. The scenes can be triggered by setting the scene state to true.

The triggering is then send to the cloud.

## Groups features
The adapter also reads out defined groups and creates corresponding states in the adapter. The group value is also polled from cloud and updated in the adapter.
When controlling groups this also is done via the cloud because else the group status will run out of sync.

## Device manager
The tab "Devices" of the admin (device manager) shows one card per device, device group and scene:
* the connection state (sub devices show the one of their gateway) and the battery level
* the most important values: power, voltage, current, energy, temperature and humidity
* switches and brightness sliders to control the device directly
* the actions "Read values now", "Connect again", "Connection settings" (IP address, protocol version, local key and "Do not connect locally") and "Delete device". The stored local key is not shown: leave the field empty to keep it, a new key has 16 characters
* the details with all datapoints of the device; the common datapoints (about 250 Tuya codes and the bits of fault datapoints) are shown with translated names, the Tuya code is in the tooltip

The switches of energy meters and circuit breakers turn off a whole circuit, so they are only switched after a confirmation: the card shows their state as an icon, a click on it asks first. In the details, these switches and datapoints that reset something on the device (e.g. the energy counter or the factory settings) ask for a confirmation too.

The button "Sync with app cloud" in the toolbar reads the devices, local keys and schemas from the app account again (only with stored app cloud credentials).

A deleted device is created again if it is still in the app account (on the next cloud sync) or if it still sends UDP broadcasts in the network. Deleting a gateway also deletes its sub devices; they come back with the next cloud sync.

## Converted/Enhanced Datapoints

The data from some datapoints are encoded and so needs to be decrypted and re-encrypted if allowed to change.

### Bitmap Fields
Some fields contain bitmaps, which means that they are a number and each bit in this number represents a state. The adapter converts these fields into substates like X-0 (for bit 0), X-1 (for bit 1) and so on. The label of the bit is set added to the name of the state.
Currently, bitfields are not writable.

### RGB Color states (IDs 24/5/colour/colour_data)
RGB Color datapoints are decoded into an object 5-rgb/24-rgb as RGB value in form "#rrggbb". The current color is decoded into that state and  can also be set by setting that state.
Make sure to use the correct mode of the lamp (white/color) because color is only relevant when the color mode is active.

### Power measurement states (IDs 5/6/7/phase_a/phase_b/phase_c)
The power measurement states are decoded into an object X-current, X-power and X-voltage. X-power is only having a value for some devices.
These states are not writable.

### Device Alarm states(IDs 17/alarm_set_2)
The alarm states are decoded into a 17-decoded object with a json as value. The JSON contains an array with the list of defined alarm types and their thresholds.
You can modify and set that JSON to change the alarm settings. The following alarm types are known (but maybe not all are supported by all devices):
* overcurrent
* three_phase_current_imbalance
* ammeter_overvoltage
* under_voltage
* three_phase_current_loss
* power_failure
* magnetic
* insufficient_balance
* arrears
* battery_overvoltage
* cover_open
* meter_cover_open
* fault

## Credits
The work of the adapter would not had been possible without the great work of @codetheweb, @kueblc and @NorthernMan54 (https://github.com/codetheweb/tuyapi) and https://github.com/clach04/python-tuya,https://github.com/uzlonewolf/tinytuya and many more.

## How to report issues and feature requests

Please use GitHub issues for this.

Best is to set the adapter to Debug log mode (Instances -> Expert mode -> Column Log level). Then please get the logfile from disk (subdirectory "log" in ioBroker installation directory and not from Admin because Admin cuts the lines). If you do not like providing it in GitHub issue you can also send it to me via email (iobroker@fischer-ka.de). Please add a reference to the relevant GitHub issue AND also describe what I see in the log at which time.

When there are issues with the Tuya App Cloud synchronisation then additional logging can be generatedf by the following process:
* Stop the adapter in Admin
* Open a shell on the ioBroker host
* execute `DEBUG=@tuyapi/cloud* iobroker debug tuya`
* get the log from the command line
Send the log with reference to the generated GitHub issue to iobroker@fischer-ka.de

## Changelog
<!--
    Placeholder for the next version (at the beginning of the line):
    ### **WORK IN PROGRESS**
-->
### **WORK IN PROGRESS**
* (@GermanBluefox) The used UDP ports 6666 and 6667 are reported to js-controller 8, which lists them for the host; if a port is already in use, the log names the instance that holds it, if that instance reported the port
* (@GermanBluefox) BREAKING: Node.js 22, js-controller 6.0.11 and admin 7.0.0 are required at least
* (@GermanBluefox) The adapter was refactored to TypeScript and the configuration dialog to JsonConfig
* (@GermanBluefox) Fixed the proxy synchronization with http-mitm-proxy 1.x
* (@GermanBluefox) Fixed the cloud relogin after too many polling errors
* (@GermanBluefox) Fixed the retry of the infrared code request after a renewal of the cloud session
* (@GermanBluefox) Fixed that the auto stop timer of a stopped proxy stopped the next started proxy too early
* (@GermanBluefox) Fixed that `info.connection` stayed true on adapter stop when cloud polling was active
* (@GermanBluefox) Fixed unhandled errors for MQTT messages without status and for failed device group polling
* (@GermanBluefox) Fixed additional cloud polling chains started by single value updates; `info.connection` could stay true without any connection
* (@GermanBluefox) Fixed the hanging initialization or cloud sync when a device could not be initialized
* (@GermanBluefox) Fixed that a failed cloud sync could answer a later sync request with a wrong result
* (@GermanBluefox) Devices that are given up after too many connection errors are now tried again (after 5 minutes, then up to every hour), also without UDP broadcast (#623)
* (@GermanBluefox) Fixed the crash on Node.js 24 when a request to the app cloud failed, e.g. on a short internet outage. Thanks to @ticaki for finding the cause (#760, #772)
* (@GermanBluefox) Fixed the unit, min/max and scaling of bitmap datapoints taken from broken product schemas ("less than min" warnings, wrong values). Thanks to @michiproep (#769)
* (@GermanBluefox) Clear error message instead of a TypeError when the login at the Tuya IoT platform fails (#766, #760)
* (@GermanBluefox) Devices connected without protocol version (e.g. after the cloud sync) now take the version of their encrypted UDP broadcast, so protocol 3.4/3.5 devices connect (#747, #761)
* (@GermanBluefox) Battery powered devices that only report "online" via the IoT platform MQTT get their values from the app cloud (#667)
* (@GermanBluefox) Added the device manager: cards for the devices, device groups and scenes with switches, values and actions (read values, connect again, connection settings, delete) and a cloud sync
* (@GermanBluefox) Updated the dependencies, removed unused ones, older changelog entries moved to CHANGELOG_OLD.md
* (@Apollon77) Updated tuyapi to 7.7.2: requests to devices that do not answer time out after 5 seconds instead of waiting forever
* (@Apollon77) Fixed the crash at every start when a device has a local key that is not 16 characters long
* (@Apollon77) Local keys, cloud credentials, tokens and session IDs are masked in the log of the adapter
* (@Apollon77) Devices created by the first cloud sync take the protocol version of an UDP broadcast received before
* (@Apollon77) Fixed that the initialization never finished when all device objects were device groups
* (@Apollon77) Existing installations keep their stored cloud credentials in the new configuration dialog
* (@Apollon77) Fixed the cloud sync button of the configuration dialog for credentials with quotes or backslashes
* (@Apollon77) Device manager: the local key is not sent to the browser and must have 16 characters; deleting a gateway deletes its sub devices too; deleted encrypted devices are added again by their UDP broadcast
* (@Apollon77) Sub devices of a gateway are polled again after the gateway reconnects

### 3.18.2 (2026-08-25)
* (@Apollon77) Removes the http-mitm-proxy patching because no longer needed

### 3.18.1 (2026-08-24)
* (@Apollon77) Fixed initial setting and value correction for special Temp values
* (@Apollon77) Updating Tuyapi to latest version to prevent parsing issues
* (@Apollon77) Adjust timestamps from MQTT
* (@Apollon77) More schema information were added/updated

### 3.17.0 (2025-01-08)
* (@Apollon77) Added support for Tuya 3.5 devices
* (@Apollon77) Fixed several errors report by Sentry
* (@Apollon77) Tried to reduce memory usage by only loading Schema definitions when needed and giving memory free afterward
* (@Apollon77) More schema information were added/updated
* (@Apollon77) Added enhanced logic for AC/DC states and generalized it for more devices
* (@Apollon77) Fixed raw data parsing for some devices
* (@Apollon77) Adjusted special handling for TempSet, TempCurrent and FloorTemp states to return correct values
* (@simatec) Responsive Design added

### 3.16.0 (2024-08-15)
* js-controller 5.0 is now required at least
* (Apollon77) Improves stability
* (Apollon77) Tries to support phase_X information with 10 bytes
* (Apollon77) More schema information were added/updated

### 3.15.0 (2023-11-23)
* (agraf) Add support to login with "Ledvance" App account
* (Apollon77) Add support to login with "Sylvania" App account
* (Apollon77) Fixed several smaller issues reported by Sentry
* (Apollon77) More schema information added/updated

### 3.14.2 (2023-03-24)
* (Apollon77) prevent state polling to hang when decide do not return new data
* (Apollon77) More schema information added/updated

### 3.14.1 (2023-02-09)
* (Apollon77) Also adjust min/max when using multipliers
* (Apollon77) More schema information added/updated

### 3.14.0 (2023-01-28)
* (Apollon77) Added special handling for needed multiplier for TempSet(2), TempCurrent(3) and floorTemp(102) objects
* (Apollon77) More schema information added/updated

[Older changelogs can be found there](CHANGELOG_OLD.md)

## License

The MIT License (MIT)

Copyright (c) 2018-2026 Apollon77 <iobroker@fischer-ka.de>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
