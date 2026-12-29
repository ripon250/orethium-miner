# Orethium device miner · Local test network 0.11.0

The same foreground worker accepts solo wallet jobs and pool tickets on desktops, Android and iOS. No miner starts when the app opens. Work consumes CPU and battery. Stop if the device gets warm.

## Verify build 23 before pairing

On a trusted computer, keep the signed `Orethium-0.11.0-Builds.json` in the same directory as your download. From a trusted source checkout with the independently confirmed key pin, run `node tools/verify-downloads.mjs ../downloads Orethium-Miner-0.11.0-Offline.html`. Replace the directory and file name for other packages. The miner's Licenses panel shows build 23. For Android, check the installed package's build code and verify the signing identity before updating.

Compare the full network ID and reward address with the local wallet before starting work. The totals on a paired device come from the wallet relay. Confirm a reward against its receipt in the wallet or explorer before relying on it.

## Continuous solo work

1. Keep the local node and its wallet open. Use the wallet’s mining page to start a paired session. The wallet keeps both signing keys and checks each proof before signing a claim. Only pair devices you control.
2. Open the downloaded HTML on the same computer or run a development app with local access to the node. For Android, connect a trusted test device over USB and run `adb reverse tcp:19748 tcp:19748`, using the node’s actual port in both places. For iOS, use the simulator with a node on its Mac or a trusted loopback forward on a development device. A shared Wi-Fi network alone cannot connect these clients.
3. Paste the private `OTH-PAIR-1` code, open the exported file or import a screenshot of its QR code. Review the exact mixed-case reward address, network and port. Keep the code private and discard any copy after use. Opening or reviewing a request makes no network calls.
4. Select **Start continuous mining**. Keep this app visible. The worker polls for solo jobs and returns each solution to the wallet. The totals reflect claims finalized for this session. Waiting for the next release or a pending claim is normal. A new slot opens about every ten minutes. The worker polls while it waits. Grant local network access if your browser prompts for it.
5. Select **Stop** to end work on the device. A proof already sent may still finalize. Clear the request, end pairing in the wallet and remove USB forwarding with `adb reverse --remove tcp:19748` when finished. Hiding the miner or a severe thermal alert pauses work until another explicit start. An expired code needs a new pairing.

Only `http://127.0.0.1:<port>/api/mining/worker` receives requests. Pairing includes the fields `format`, `network`, `from`, `port` and a short-lived `token`. It grants access to the work relay for this wallet. No signing keys belong in this client. Requests are JSON POSTs with the token and optionally a solution, nonce and epoch. The worker checks the returned job against the reviewed wallet and network. It skips stale proofs and stops on relay errors. An unpaired job uses no network.

## Desktop and pool workers

Open `phone.html` in a browser or double-click `Start-Miner.cmd` on Windows. The desktop layout puts job input and status side by side. Use the main node's Mining page for solo GPU or CPU work. For a direct terminal connection to a test pool use `node pool/worker.mjs run <worker-file>` in the project root. Type `MINE` once to continue across work ranges and rounds. Press Ctrl+C to stop. The pool operator can authorize automatic settlement in a separate terminal using the [operator guide](https://github.com/ripon250/orethium/blob/v0.11.0-dev.23/pool/README.md).

For an offline pool job export a public `OTH-POOL-1` ticket for 13-bit shares or an `OTH-POOL-2` ticket for 14–16 bit shares. Load its JSON into the app, confirm the pool account, worker name, payout address and network, and press **Start on this device**. Copy the full returned JSON packet to the desktop worker. Never transfer the operator key or worker credential to the phone. The [operator guide](https://github.com/ripon250/orethium/blob/v0.11.0-dev.23/pool/README.md) explains enrollment, assignment, result submission and reward reconciliation. A ticket covers 65,536 candidates and ends at the first network proof or the end of the range. The device may find shares without finding a full proof. The pool operator controls the final payout.

## Distribution limits

These are development builds for local testing. [Apple App Review Guideline 3.1.5](https://developer.apple.com/app-store/review/guidelines/#cryptocurrencies) requires off-device cryptocurrency mining. [Google Play's blockchain policy](https://support.google.com/googleplay/android-developer/answer/13607354?hl=en) restricts on-device mining and permits remote management. Keep these builds out of the stores. A public store build would need an off-device architecture and separate review.

Open `phone.html` in a browser that runs local JavaScript, or install the separate Android debug build on a test device. The HTML contains its own code, styles, fonts, logo, QR reader and license notices. The desktop node also offers the same file as an attachment at `/api/miner-download`. A phone can work offline after receiving the file and a request. Some mobile file previewers disable JavaScript. The Android project packages the page in a WebView.

## Complete one offline test claim

1. On the desktop, open [Mining](http://127.0.0.1:19748/mining) with a local dual-signature wallet. Use the port printed by your installation if different. Select **Phone** to display a public work request for that wallet.
2. Transfer the public request as a QR screenshot or JSON file, or paste the request text into the phone page and select **Review request**. The phone accepts PNG, JPEG and WebP images. Crop large screenshots around the code. Never provide a seed, signing key or backup.
3. Compare the complete recipient, network ID, epoch and nonce against the desktop wallet. Offline validation cannot establish who sent the request or whether those values are still current.
4. Press **Start on this device** to run one bounded CPU session. No work starts when a request is loaded. Select **Stop** at any time. Hiding the page stops the run and it stays stopped until another explicit start.
5. Enter the decimal proof on the desktop mining page. Check the transaction there and sign only if correct. A changed nonce or epoch requires fresh work.

Offline tickets cannot see available mining funds. Check the current quote on the desktop before signing. The first era allows up to **3,802.570652 test OTH** per eligible proof. The maximum halves every two UTC calendar years, rounded to whole micro-OTH. Staking draws on the separate premine.

### How the 50-year schedule works

The first finalized block anchors the 50-year clock. Each of the 25 eras has 105,192 reward slots, for a total of 2,629,800. A slot lasts about ten minutes. Its average length varies from 599.59 to 600.41 seconds so each era ends on its UTC anniversary. A February 29 start uses February 28 in non-leap years and returns to February 29 when the anniversary falls in a leap year.

| Era | Years from first block | Maximum test OTH per proof |
| --- | --- | --- |
| 1 | 0 to 2 | 3,802.570652 |
| 2 | 2 to 4 | 1,901.285326 |
| 3 | 4 to 6 | 950.642663 |
| 25 | 48 to 50 | 0.000227 |

Each slot unlocks part of the 800 million OTH mining budget. Unused funds carry forward until the end of year 50. Other miners may claim first, so the payout can be smaller than the era maximum. If the available amount reaches zero, wait for the next release and check the nonce and epoch again. A proof alone pays nothing. Unclaimed funds stay unissued when the schedule closes.

The consensus domain is `OTH/EMISSION/3`. Obtain a fresh pairing or work ticket from the matching network before starting the new schedule.

This tool cannot sign transactions, grant wallet access, start validators or change consensus. It targets the local development network only. Test OTH has no market value.

## Device limits

Choose **Reduced CPU usage** before starting to request 3 ms bursts and at least 42 ms gaps. The kH/s display includes idle time. Android 10+ and the iOS source provide coarse OS thermal states. Severe heat pauses work and prevents another start until the OS reports recovery. A regular browser displays N/A and cannot perform this check. No client restarts automatically. A simulated thermal event checks the pause behavior in a browser. No actual overheating test was performed.

The default mode uses one foreground JavaScript task with short work intervals of roughly 6 ms and at least 20 ms between bursts. Offline jobs stop after finding a proof, reaching 2,097,152 attempts, or reaching a 55-second time budget. The bar measures the offline session budget used. Another explicit start can continue at the next candidate while the page stays open. Paired sessions keep checking for new work until stopped or paused. Clearing the request or reloading resets the session. There is no background service or saved work queue. Stop if the phone becomes warm or battery use is a concern.

## Protocol and checks

The UTF-8 `OTH-WORK-1` JSON object requires `format`, `network`, `from`, `nonce` and `epoch`. Wallet and pool jobs may also include `networkBits` from 19 through 22. Omission means 18. The network is 64 lowercase hexadecimal digits. The mixed-case OTH address must match the browser client's checksum. Nonce starts at 1 and epoch at 0. The client uses the local node's SHA-256 work format and checks the required leading zero bits. The network target and the lower pool share target are separate. A share below the network target will never end a search early. See [the shared ledger verifier](https://github.com/ripon250/orethium/blob/v0.11.0-dev.23/ledger/mining.mjs), [the phone implementation](proof.js) and [the interoperability tests](proof.test.mjs).

Run the following from the repository root with the locked Node.js dependencies installed. The browser check also needs Google Chrome. Supply `--save` to replace `evidence/phone.json` after a passing browser run.

```sh
node miners/build.mjs
node --test miners/proof.test.mjs
node miners/check.mjs
```

The browser test loads the standalone file offline, imports a fixed public fixture as text, JSON and a QR image, checks the manual and page-hide stops, and validates the displayed result with the native ledger code. A separate synthetic loopback relay checks continuous work, wallet totals, stale work and session expiry. Use `node miners/check.mjs --imports-only` to check the inputs and thermal updates without starting work. The build updates the standalone fallback SHA-256 in `services/downloads.mjs`. A signed release catalog needs separate approval and publication.

## Android source

The `android` directory is an Android Gradle project for `dev.orethium.phoneminer`, version 0.11.0, minimum API 28 and target API 36. Use JDK 17 and Android SDK 36. Run the HTML build above before opening the Android project or running `gradle :app:assembleDebug` from `miners/android` with a compatible Gradle installation. The build includes `phone.html` as an asset and `web/assets/oth.png` as the launcher icon. The app requests INTERNET for paired work. A native bridge limits requests to the loopback proof relay and blocks redirects. Its file chooser uses the system document picker for one local file. The WebView blocks network loads, denies navigation and stops the foreground task when paused.

The supplied APK is a local debug build assembled directly with the Android SDK tools. Signature, ZIP alignment, manifest and embedded page parity were checked. An earlier 0.11 build on an Android 15 emulator accepted a test ticket via the system file picker, processed a 22-bit job with a 16-bit pool target and returned the same two shares as the desktop worker. Physical phones, thermal behavior and real-world performance remain untested. No signing credentials are packaged.

## iOS source

On macOS open `ios/OrethiumMiner.xcodeproj` in Xcode, select your development signing team and use an iOS 16 or newer simulator or development device. Keep `phone.html` alongside the `ios` folder. Xcode includes that file as a bundle resource. The nonpersistent WebView loads only the bundled miner, and the app requests a stop when it loses focus or backgrounds. The source archive includes the built page. It was inspected on Windows and still requires a macOS compile, code signing and iOS runtime testing.

## Rust portal and pool

For the standalone Rust network open the native wallet portal, verify its genesis and create or unlock a disposable Suite 04 wallet. Start CPU explicitly, or choose Pair miner and use the printed command on the same machine. Only the Rust client recognizes the new OTH-PAIR-2 file. A paired worker proposes proofs. The browser holds the keys and signs each claim. Stop revokes the pairing. A missing browser heartbeat expires the worker lease in 60 seconds. Preserve the encrypted wallet backup, remove expired pairing files and never upload a pairing file.

The native development pool separately supports bounded work tickets and a reviewed two-transaction settlement. See docs/POOL-23.md and docs/PORTAL-23.md in the full checkout. No public pool or real-money payouts are enabled.
