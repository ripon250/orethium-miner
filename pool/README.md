# Orethium local mining pool

A pool coordinates work across enrolled devices and divides a confirmed mining reward. Orethium still uses four validators to finalize blocks. Workers contribute proofs to the operator's mining claim. They cannot sign blocks, modify payout addresses, unlock wallets or trigger transfers through the worker API.

This is a **local development pool for test OTH**. The operator receives the reward in a dedicated account before paying participants. They could withhold it. Workers should verify both settlement IDs in Explorer. No public network, market value, exchange listing, Bitcoin ASIC compatibility or production custody is implied.

## Try the complete workflow

Run Node 24.21 or newer in the extracted project root. Install the locked dependencies using `npm ci`. The portable worker depends on the source packages. A full suite 04 node must be running locally. Keep each service in its own terminal.

1. Start `node server.mjs`. The default URL is `http://127.0.0.1:19748`. Use a private folder outside the source tree for pool data. It must be different from the node data directory. Windows uses DPAPI by default. For other systems supply a new, private `OTH_POOL_PASSWORD` of at least 16 characters through your secret manager when initializing, claiming, paying, running automatic settlement or signing receipts. Keep it out of worker and listener environments. Never reuse a node or wallet password.
2. In another terminal, initialize the pool once. Compare its installation ID with the one you trust. Save the whole private directory together, including the encrypted signer, vault and SQLite file, when no command or worker service is using it. Loss of the operator vault or its password can prevent every payout.
3. Enroll one worker per device. Use the mixed-case public OTH receiving address belonging to the participant. Keep the credential file private. Only a verifier of its random 256-bit bearer token is stored in the coordinator's database. Give the participant only their own credential over a private channel. For a direct worker test, keep the credential on this computer.

```powershell
node pool/operator.mjs init ../pool-data
$recipient = Read-Host 'Full worker OTH address'
node pool/operator.mjs enroll ../pool-data desk01 $recipient ../worker01.json
node pool/operator.mjs serve ../pool-data
```

4. Use a third terminal for a worker. Verify the network, pool, worker name and full payout wallet. Type `MINE` once to authorize continuous work on one CPU thread across ranges and rounds. Mining consumes electricity and can heat your device. Keep the terminal attended. Minimizing it does not pause CPU work. **Ctrl+C stops this worker.** Starting it again requires fresh confirmation. Commands with redirected input or output cannot start a session.

```powershell
node pool/worker.mjs status ../worker01.json
node pool/worker.mjs run ../worker01.json
```

5. For a phone or offline machine, use the following commands instead of `run`. Export the ticket, transfer only `ticket.json` to the [offline app](../miners/README.md) and start one search. Save the entire returned JSON packet as `result.json` on this computer. Submit it with that worker's credential. For another ticket use a new filename. An empty share list closes a searched range without credit.

```powershell
node pool/worker.mjs export ../worker01.json ../ticket.json
# After completing the job on the device
node pool/worker.mjs submit ../worker01.json ../result.json
```

6. Choose either [automatic settlement](#automatic-settlement) or the default manual procedure. For manual settlement, enter the exact `won` round ID to sign and submit a mining claim. **Pause after the claim.** Review its finalized ID, the actual reward and every proposed recipient and amount. Pass the exact approval digest to `pay`. This uses only local test funds.

```powershell
node pool/operator.mjs report ../pool-data
$round = Read-Host 'Winning round ID'
node pool/operator.mjs claim ../pool-data $round
```

```powershell
$approval = Read-Host 'Reviewed payout digest'
node pool/operator.mjs pay ../pool-data $round $approval
node pool/operator.mjs report ../pool-data $round
```

7. Compare both transaction IDs at `/explorer`. The web Mining page lists the latest three transfers tagged with pool memos. Any sender can write a matching memo. Check the account and amounts against your report.

Revoke access with `node pool/operator.mjs revoke ../pool-data desk01`. Enroll the same name and same payout address with a fresh file to rotate its token. File creation and write errors roll back the credential change. After an interruption, check the new file with the worker `status` command before retiring your old copy. A file written before an interrupted database commit may be inactive. Already accepted shares survive revocation. A different payout address requires a different worker name. Anyone with local filesystem access to the pool database is within the operator trust boundary. Restrict access to the operator OS account.

## Automatic settlement

Run this optional command in a separate, attended operator terminal alongside the worker service. Neither `serve` nor `serve-tls` activates signing. Use a dedicated pool wallet with no unrelated spending activity. Run only one signer per pool.

```powershell
node pool/operator.mjs auto ../pool-data
```

Review the network digest, pool address, maximum reward per round in micro-OTH and every worker's immutable payout address. Disabled names can have shares earned before revocation. Type **AUTO PAY** to authorize the current winning solution and subsequent rounds until you stop. Press Enter to cancel. A new session needs a new review. Adding or revoking workers stops the signer when it detects a roster change.

The signer sends one hybrid claim for each eligible winning round. It checks the receipt, replays certified history to measure the actual reward, computes the exact proportional payment digest and signs one hybrid payout with zero operator fee. Only addresses with credited work and nonzero rounded amounts receive funds. The operator terminal prints the claim and paid reports. The separate worker service keeps issuing eligible ranges. A share alone does not guarantee a payment.

**Ctrl+C in the operator terminal stops new signing.** A submitted transaction may still finalize. Stop each worker separately. If either reply is lost, the operator exits without resending. Inspect `node pool/operator.mjs report ../pool-data`. Finish any `claiming`, `claimed` or `paying` round using the exact manual commands above before starting a new automatic session. Never run manual settlement concurrently with the automatic signer.

### Waiting for work

The first finalized block opens slot 1. The schedule lasts exactly 50 UTC calendar years. Each of 25 two-year eras opens 105,192 slots, about ten minutes apart. The first proof can earn up to 3,802.570652 test OTH. The final era pays at most 0.000227 OTH per proof. Unused funds carry forward until the cutoff. A block can contain at most one mining claim. The coordinator derives every payout from the certified balance increase.

When a round closes or its epoch changes, the worker waits for another eligible ticket. When the available mining budget is empty, the worker sleeps without hashing until the estimated next release. The wait rounds up to a whole second and can reach 601 seconds in an era with a leap day. It then requests a fresh assignment. Stopping interrupts this wait. The worker also waits when its per-round assignment limit is reached. The worker exits on revocation, a network error, an invalid acknowledgment or the end of mining. Check `status` after interrupted submissions before starting a fresh session.

## Read-only pool explorer

An operator or participant on the same trusted machine can inspect the coordinator through a separate local service. From the project directory, start the following command in a new terminal after the pool has been initialized. Use the same pool data path as the operator.

```powershell
node pool/dashboard.mjs ../pool-data
```

Open [Mining pool](http://127.0.0.1:19849/). No worker credential, signing password or active mining session is required. A new pool with no workers shows zero totals. Viewing the page does not request a ticket, start a miner, sign a claim or distribute funds. It can stay open alongside the worker service.

- The dashboard uses SQLite in read-only mode. It reads the local coordinator's records every five seconds while visible. **Feed live** means the dashboard read that database successfully. The worker service and validators may be stopped. Manual refresh is also available.
- Choose a round to see its phase, network target in bits, verified shares, returned tickets, claimed OTH and the two final transaction IDs when available. The public API exposes each round’s original target as `networkBits`. Rounds predating variable network difficulty use 18. Share bars compare counts on the displayed page. The coordinator marks unconfirmed work expired when it detects a changed epoch or nonce. A previously saved open phase does not establish that the work is still eligible.
- **To distribute** includes approved mining claims awaiting a confirmed payment. **Paid to workers** includes settled rounds only. The dashboard omits unconfirmed signatures and transaction IDs. Once paid, use the batch transaction in Explorer to check your own destination and amount. This service reports what the coordinator recorded. Validate independently with the signed ledger before relying on it.
- The local feed at `GET /api/rounds` reports the public network digest, last observed coordinator height, aggregate statistics, up to eight rows, and a pagination cursor. Use `GET /api/rounds?before=N` with the previous response's positive `next` value. A null cursor marks the end. All currency values in JSON are integer micro-OTH. No payout addresses, worker names, credentials, raw transactions or proof candidates are returned. Opening a final receipt in Explorer reveals its public on-chain parties and amounts.
- The dashboard binds to IPv4 loopback. `OTH_DASH_PORT` overrides 19849. To pin the pool, set `OTH_POOL_NETWORK` to the expected 64-character lowercase installation digest from a trusted record. A mismatch prevents startup. `OTH_POOL_NODE` selects the trusted loopback Explorer origin, normally `http://127.0.0.1:19748`. Links are suppressed if the selected node is unavailable, stale or from a different network. Cached node checks may lag by up to two seconds.
- No user authentication is performed on the read-only dashboard. Any local process with loopback access can view aggregate statistics. Never distribute the pool database, expose this port on a public interface or forward it to another machine. To stop just the dashboard, press Ctrl+C in its own terminal.

## Optional enrolled-worker TLS

Use `serve-tls` for devices reaching the pool over a private network. The normal `serve` command remains HTTP on IPv4 loopback. A TLS listener authenticates each worker by certificate and by its separate enrollment token. Neither mode makes the node RPC remotely accessible. Start only one worker listener against a pool database.

Provision a dedicated private CA through your operator PKI. Generate a separate key locally for the server and each worker. Sign each leaf directly with the CA. Give the server an exact IP or DNS subject alternative name and serverAuth only. Give each worker clientAuth only. Keep the CA signing key offline. The TLS profile directory on **each** system must be private to its service account, outside the project and backup exports. Restrict file permissions before provisioning keys. Use regular files without symbolic links.

| File | Contents | Limit |
|---|---|---|
| `ca.pem` | One trusted self-signed CA certificate, public part only | 16 KiB |
| `cert.pem` | This machine's single current leaf certificate | 16 KiB |
| `key.pem` | This machine's matching unencrypted private key, readable only by the service account | 32 KiB |
| `transport.json` | UTF-8 profile for the appropriate role below | 128 KiB |

Exchange **public certificates only** over an authenticated channel and check their SHA-256 fingerprints independently. Compute a pin from each public leaf with the following command. Replace the path as appropriate.

```powershell
node -e "const {X509Certificate}=require('node:crypto');console.log(new X509Certificate(require('node:fs').readFileSync(process.argv[1])).fingerprint256.replaceAll(':','').toLowerCase())" ../desk01-tls/cert.pem
```

In `../pool-server-tls/transport.json`, replace the placeholder with the worker's 64 lowercase hex digits. Each of up to 1,024 worker names and certificate pins must be unique. The example stays on loopback. For an enrolled remote host, explicitly choose one private interface IPv4 address in `bind`, a matching certificate IP or lowercase DNS name in `identity`, and firewall the port to the intended devices. Wildcard binds are rejected.

```json
{"bind":"127.0.0.1","identity":"127.0.0.1","workers":[["desk01","<desk01 certificate fingerprint>"]]}
```

In `../desk01-tls/transport.json`, use the pinned **server** certificate fingerprint. The worker name must match the enrollment file exactly.

```json
{"worker":"desk01","serverSHA256":"<server certificate fingerprint>"}
```

Stop the previous listener with Ctrl+C. On the server run `node pool/operator.mjs serve-tls ../pool-data ../pool-server-tls`. In the worker terminal use the printed HTTPS origin with no path. Review the returned identity and receiving address before running a job.

```powershell
$env:OTH_WORK_TLS = '../desk01-tls'
$env:OTH_WORK_URL = 'https://127.0.0.1:19848'
node pool/worker.mjs status ../worker01.json
node pool/worker.mjs run ../worker01.json
```

The worker supports the same export and submit commands over TLS. It requires TLS 1.3 with X25519MLKEM768 key agreement, TLS_CHACHA20_POLY1305_SHA256 and HTTP/1.1. It checks the certificate chain, name and leaf pin before sending the bearer credential. Certificate authentication still depends on the provisioned PKI. The disposable test certificates use conventional signatures. The client rejects redirects and has no plaintext fallback. Use `revoke` immediately on loss of a device, remove its pin and restart the listener. For renewal, provision new certificates, verify and replace the affected pins out of band and restart both ends. Rotate a lost credential independently.

## Device protocol

Send **POST** with `Content-Type: application/json`, `Authorization: Bearer <worker token>` and a standard content length. The default listener is `http://127.0.0.1:19848`. Browser origins are rejected in both modes. Maximum request body is 4,096 bytes. The operator can set `OTH_POOL_NODE` and `OTH_WORK_PORT`. Worker clients can set `OTH_WORK_URL` to another loopback port or configure [mutual TLS](#optional-enrolled-worker-tls). No worker endpoint receives pool keys.

| Endpoint | Request | Response |
|---|---|---|
| `/v1/job` | `{}` | Public OTH-POOL-1 or OTH-POOL-2 ticket. A second fetch returns the unfinished range. |
| `/v1/share` | `{"round":"<64 hex digits>","start":0,"shares":[...]}` | Start, accepted count, solution or null, and replay flag. |
| `/v1/status` | `{}` | Latest round, worker share count and proposed or paid aggregate amount for the address. Check phase and Explorer for finality. |
| `/v1/stats` | `{}` | Authenticated worker-only policy, next target, lifetime assignments, returned ranges, shares and normalized work units. |

A definite temporary refusal returns HTTP 409 with a `Retry-After` delay of 1 to 601 seconds. Request a fresh assignment after waiting. The worker does not automatically repeat a share write after an unknown outcome. Other errors stop the session.

The base ticket fields are `format`, `network`, `from`, `nonce`, `epoch`, `round`, `start`, `count`, `worker` and `payout`. Keep the network ID and round in lowercase hexadecimal. Preserve case in addresses and worker names. The pool signer owns `from`. Check `payout`, `from` and `network` against the previously established credential before doing work. No bearer credential goes to the offline device.

Use the same [network challenge](../ledger/mining.mjs) as the web miner. The round ID is the lowercase hex SHA-256 digest of the UTF-8 lines `OTH/MINE/1`, network, from, decimal nonce and decimal epoch joined by LF with no trailing newline. For each candidate in the half-open interval `[start, start + 65536)`, append four unsigned big-endian bytes to the 32 raw challenge bytes and compute SHA-256. Return every candidate meeting the share target in ascending order exactly once. Stop at the first result meeting the network target and include it last. See the [reference worker](worker.mjs), [browser implementation](../miners/proof.js) and [device fixture](pool.test.mjs).

The coordinator checks each candidate against its assigned range and rechecks the full proof using the ledger verifier. One job response can contain up to 256 distinct shares. A matching retry returns the same acknowledgment without crediting twice. Conflicting responses, wrong ranges and closed rounds fail. An unanswered ticket remains assigned to the same worker until that round ends. There are at most 1,024 enrolled names, 256 ranges per worker per round, 65,536 possible ranges per round and 32 requests per second per credential. Use `status` to resolve an ambiguous submission.

## Variable worker targets

The default target is 13 bits. An operator can choose a stricter target for the current desktop worker. This reduces the expected number of returned shares. Targets affect only the pool's internal credit accounting. A mining solution always needs the ledger's current 18–22 bit proof and a separate suite 04 claim.

```powershell
node pool/operator.mjs target ../pool-data desk01 15
node pool/worker.mjs stats ../worker01.json
node pool/operator.mjs target ../pool-data desk01 auto
```

| Worker target | Credited units per accepted share | Auto selection from median return time |
| --- | --- | --- |
| 13 bits | 1 | At least 500 ms, or fewer than five timed returns |
| 14 bits | 2 | 250 to under 500 ms |
| 15 bits | 4 | 125 to under 250 ms |
| 16 bits | 8 | Under 125 ms |

In automatic mode the five most recently issued completed jobs determine the next target. Elapsed time includes network and operator delays. Treat it as a convenience for an enrolled worker. A ticket retains its original target across restarts, operator policy changes and retries. Fewer returned shares mean higher payout variance. Harder targets do not guarantee more reward. Statistics include expired jobs and do not establish a claim to money.

The 13-bit ticket remains `OTH-POOL-1`. Higher targets use `OTH-POOL-2` with one additional integer field `shareBits`, from 14 through 16. Keep the same challenge, packet, order and range. Network difficulty is separate and defaults to 18 bits. A higher target is carried by the optional `networkBits` field. Return only candidates meeting the assigned target. Acknowledgments include `shareBits` and `units`. Desktop workers validate the solution and credited work, and interactive sessions compare the credited target with their saved ticket. The 0.11 offline and phone clients process both formats and check network difficulty independently from share difficulty. Earlier phone builds support only 13-bit shares at the default network difficulty.

Stop old worker services and back up the closed pool directory before upgrading. The coordinator adds policy and timing tables automatically. All older jobs are assigned 13 bits and one unit per accepted share. Keep every coordinator, desktop worker and payout tool on 0.10 or later after enabling variable targets. Older versions cannot interpret weighted credits. The read-only dashboard reports both raw share counts and weighted units. The operator report's per-address `count` is the number of work units.

## Verify a paid round

After the recorded phase is `paid`, the operator can use the pool vault to create a separate signed work statement. Keep the file private to participants. It includes addresses, accepted work candidates and the signed claim and payment transactions. Worker names, credentials and private keys are excluded. A participant must obtain the pool address, installation digest and round ID independently.

```powershell
node pool/operator.mjs receipt ../pool-data $round ../paid.json
$network = Read-Host 'Trusted network digest from enrollment'
$pool = Read-Host 'Trusted pool OTH address'
$round = Read-Host 'Original worker ticket round'
node pool/receipt.mjs ../paid.json $network $pool $round
```

The verifier checks both signatures on the detached statement, claim and payment, the challenge, range assignments, share targets, winning solution and exact proportional split. Offline verification returns `certifiedInclusion=false`. Compare your saved assignments and submitted shares with the statement. The operator can omit work. The statement cannot prove every submitted share was counted or that a worker actually searched a full range.

For confirmation, append the independently trusted genesis pin, claim height, payout height and one or more local 0.10 reader origins. For example, if the claim is at height 11 and payment is at height 12, run this command.

```powershell
node pool/receipt.mjs ../paid.json $network $pool $round $pin 11 12 http://127.0.0.1:19749
```

The [certified block checker](../network/COMPACT.md) verifies inclusion of both transaction IDs and requires the expected network and committee. It checks two historical blocks. Only complete ledger replay can independently establish the mined balance change. The coordinator already performs that replay when settling. None of these commands starts a mining session.

## Accounting and recovery

The first accepted full solution freezes the round. Only shares accepted by then count. A changed epoch or account nonce invalidates an unclaimed round. A later job starts a fresh round. No payment is due for expired work. Budget exhaustion can temporarily prevent a claim. Check the current emission window and retry while the epoch and nonce remain valid.

The default fee is zero. Shares are combined by payout address. The pool floors each proportional payment in integer micro-OTH, awards leftover units in descending remainder order and breaks equal remainders by ascending address. Addresses receiving zero units are omitted from the transfer. Each claim and each payout uses a separate hybrid transaction. The operator verifies the signed block history against the pool network before recording amounts. This implementation replays from genesis during settlement, which suits bounded test ledgers. It makes no throughput guarantee for large histories.

If a response is lost, repeat the **same command** for the same round and approval digest. The signed intent is committed locally before broadcast. A retry checks the account nonce and reconciles the recorded transaction ID. A missing receipt or mismatched balance halts settlement. Investigate using a verified local copy of the ledger. Never discard the pool database to clear an unresolved payment. An unpaid claim blocks new assignments by design.

## Public operators and hardware

This reference follows the work assignment and easier-share approach described in the [Bitcoin developer mining guide](https://developer.bitcoin.org/devguide/mining.html). An Orethium ticket differs from a Bitcoin header. A stock Stratum client or fixed-function Bitcoin double-SHA-256 ASIC cannot directly run this protocol. An operator needs compatible programmable firmware or a custom adapter implementing these exact job and response rules. The web GPU miner currently supports individual jobs. The bundled pool client works on CPU.

A public deployment would require independent validators, managed certificate enrollment and revocation, perimeter rate limits, operator key isolation, external review of settlement and accounting, incident recovery, economic testing, and a network with an approved genesis. Keep the development listener and the full node private. No public pool is registered by installing this package.

## Verify locally

```sh
node --test pool/pool.test.mjs
node --test pool/tls.test.mjs
node --test pool/dashboard.test.mjs
node --test pool/work10.test.mjs
node pool/dashboard-ui.mjs --fixture
node miners/check.mjs
```

Tests use disposable installations, token rotation, stale rounds, signed receipts from four local validators and lost replies after both commits. They cover interactive-only startup, crossing round boundaries, cancellation during a wait, roster changes, automatic payment and waiting for issuance on loopback and mutual TLS. The browser fixture uses public job data only.

The dashboard browser exercise requires Chrome and the development dependencies. The explicit `--fixture` option starts an isolated temporary four-validator chain, runs a bounded worker exercise, signs and settles a test reward with disposable keys, and inspects both final receipt links and the five supported viewport widths. No user ledger or credentials are accessed.

The TLS suite uses PowerShell 7 (`pwsh`) for disposable certificate generation. It exercises separate worker identities, tickets and submissions, certificate and token rejection, revocation and profile limits on loopback. It never binds an external interface.
