# iPhone keystone runbook (RFC 0014 S4)

Runs the `ios-app` engine against one real iPhone. The keystone is [`test/keystone/ios-device.keystone.test.ts`](../../../test/keystone/ios-device.keystone.test.ts). It never runs in CI.

**No run is recorded yet.** Until one passes, the device path stays unverified on hardware.

## What you need

- A Mac with Xcode, and Node with this repository installed (`pnpm install`).
- A dedicated test phone with no personal data, on a network you control. WebDriverAgent has no authentication, so any machine on that network can drive the phone while the runner is up.
- An app of your own on the phone. A phone session refuses to open on an Apple app such as Settings. The app needs a first screen with a label that opens a second screen, and a label that shows only on that second screen. It must not show a permission prompt at start.

## Prepare the phone

1. Follow [RFC 0008](../../rfcs/0008-native-app-control.md) section 10.4: Developer Mode, pairing, Connect via network, Auto-Lock set to Never.
2. Build and start WebDriverAgent with section 10.3: `scripts/ios/wda-run.sh build`, then `run`, both with `TARGET=device`. Leave `run` open.
3. Check the endpoints: `WDA_URL=http://<PHONE_IP>:8100 scripts/ios/wda-run.sh probe`.
4. Find the phone's identifier with `xcrun devicectl list devices`. After an unpair and a new pairing, look again, because it may have changed.

## Run it

Allow Local Network for the terminal when macOS asks. Unlock the phone, then:

```bash
export BROWX_KEYSTONE_IOS_WDA_URL=http://<PHONE_IP>:8100
export BROWX_KEYSTONE_IOS_DEVICE=<identifier or hardware UDID>
export BROWX_KEYSTONE_IOS_APP_ID=<bundle id of your app>
export BROWX_KEYSTONE_IOS_TAP_LABEL="<label on the first screen>"
export BROWX_KEYSTONE_IOS_SHOWN_LABEL="<label only on the second screen>"
pnpm test:keystone test/keystone/ios-device.keystone.test.ts
```

With none of the five set, the phone cases skip. With some set, the run fails and names the others. A locked, unpaired, disconnected or unreachable phone also fails the run.

The keystone sets the engine's own variables itself. It allows your phone and your app, and no deep link scheme.

## What it checks

| Case                                               | What a pass shows                                          |
| -------------------------------------------------- | ---------------------------------------------------------- |
| Snapshot of the first screen, and `app_foreground` | The real `/source` and `activeAppInfo` replies parse       |
| Screenshot                                         | The PNG is a whole multiple of the screen's size in points |
| Tap on the first label                             | The second screen shows                                    |
| The old ref, and an identifier that does not exist | Both refuse                                                |
| Swipe and pinch                                    | WebDriverAgent accepts both                                |
| Settings, which is off the app list                | Refuses with `ios-device-system-app`                       |
| A deep link with an unlisted scheme                | Refuses with `ios-device-scheme-not-allowed`               |
| A tap after `press home`                           | Refuses at the fence, `ios-device-foreground-not-allowed`  |

## Record the run

1. The run prints an evidence block: date, iOS version, model, transport, WebDriverAgent build, guard rails and snapshot times. Add the macOS, Xcode, WebDriverAgent commit and browxai commit lines from RFC 0008 section 10.7.
2. Check that the block has no identifier, device name, address or team id. Do not paste the rest of the output: a failure message from the engine can hold the phone's identifier.
3. If every case passed, add the CHANGELOG line and update the `ios-app` (real device) row, as [`engine-evidence.md`](../release-process/engine-evidence.md) says.
4. Stop the runner with Ctrl-C.

## Replace the hand-written `devicectl` fixture

`src/engine/adapters/ios/__fixtures__/devicectl-devices.ts` was written by hand. To get a real sample without personal data:

```bash
xcrun devicectl list devices --json-output /tmp/devices.json
node scripts/ios/devicectl-sample.mjs /tmp/devices.json
rm /tmp/devices.json
```

The script keeps the keys, models, versions and states, and masks every other string and number. Read its output, compare the keys with the fixture, and update the fixture with made-up identifiers.

RFC 0014 section 17 lists 13 more facts to check on the same Mac. Items 1, 2, 3, 6, 7 and 8 come up during the steps above, so note them as you go.
