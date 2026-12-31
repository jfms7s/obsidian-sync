# Obsync

End-to-end encrypted sync for [Obsidian](https://obsidian.md) vaults, through a server you run yourself.

- **Your notes are encrypted on your devices.** The server stores only ciphertext. It cannot read note contents, file names or folder names.
- **Self-hosted and free.** One small Go binary (or container) and one data volume. No CouchDB, no cloud account.
- **Desktop and mobile.** The plugin runs on Windows, macOS, Linux, iOS and Android.
- **No silent data loss.** Concurrent edits are merged line by line, or both versions are kept (the other one as a conflict copy). Earlier versions and deleted files can be restored.

Obsync has two parts: the server `obsync` (this repository's `server/`) and the Obsidian plugin (`plugin/`). Release 0.5 covers sync for one account across several devices, with two-step sign-in, synced Obsidian settings, a vault-wide ignore file and a headless client for machines without Obsidian (also as a container image that can sync only chosen folders). Sharing a vault between accounts, single sign-on and a web admin interface are planned for later releases.

## How it works

Each device keeps a vault folder, as Obsidian does. The plugin watches it and talks to the server over HTTPS:

1. A changed file is split into chunks, each chunk is encrypted on the device, and the server stores the ciphertext under an opaque id. The file's path is encrypted as well.
2. The server keeps an ordered log of changes per vault and tells the other connected devices (over a WebSocket) that there is something new.
3. Those devices download the chunks, decrypt them, and write the files. If you edited the same file meanwhile, the two versions are merged with a three-way merge. If they overlap, your version stays and the other one is saved next to it as `name (conflict <device> <date time>).md`.

Every 15 minutes (and when the app starts or reconnects) the plugin also compares its whole vault with the server, so changes made while Obsidian was closed are picked up.

### What the server can see

| The server sees | The server cannot see |
|---|---|
| Account names, device names and platforms, IP addresses | Note contents |
| Sizes and times of changes, number of files and versions | File and folder names |
| Which chunks are identical within a vault | The vault's name |

A server operator who is also an attacker can withhold data, roll it back to an older state, or refuse service. Obsync detects a server restored from a backup and keeps your newer local edits, but it cannot force a dishonest server to behave.

### Keys

- Your **encryption passphrase** is separate from your account password. It protects the keys that encrypt your vault. Nobody can reset it for you.
- When you set it up, you also get **24 recovery words**. They unlock the account on a new device if you forget the passphrase. Write them down and keep them somewhere safe: they are shown once.
- A device keeps the unlocked keys in the app's local database, so you only enter the passphrase when you add a device. **Other plugins you install can read that database**, so install only plugins you trust. (The notes on that device are readable by them anyway.)

## Run the server

You need a machine with a public name, ports 80 and 443 open, and Docker with the compose plugin. The example stack runs the server behind [Caddy](https://caddyserver.com), which gets and renews a certificate by itself. The plugin requires HTTPS (plain `http://` works only for `localhost`).

```bash
git clone https://github.com/jfms7s/obsidian-sync
cd obsidian-sync/deploy/compose/single-node
cp .env.example .env
$EDITOR .env            # set OBSYNC_DOMAIN to your host name
docker compose up -d
```

Create an account. The password is read from the terminal (or from standard input):

```bash
docker compose run --rm obsync admin user create --username alice
```

Everything the server stores (the database and the encrypted chunks) is in the `obsync-data` volume (Docker names it `obsync_obsync-data`), which is also all you need to back up. Either take a backup while the server runs with `obsync admin export` (see [Backups](#backups)), or stop the server while you copy the volume (`docker compose stop obsync`, copy the volume, `docker compose start obsync`): a plain copy taken while the server writes can catch the database half-way through a write. The convergence suite restores both copies of a stopped server and copies of a running one taken between two requests. `docker compose logs -f obsync` shows what it does. The server never logs tokens, keys, passphrases or encrypted payloads.

The image is published as `ghcr.io/jfms7s/obsync` with a tag for every release. Pin a release in `.env` (`OBSYNC_VERSION=0.5.0`) rather than following `latest`.

### Without Docker

Each release has a static `obsync` binary for Linux (amd64, arm64), macOS (amd64, arm64) and Windows (amd64): `obsync_X.Y.Z_<os>_<arch>.tar.gz`, or `.zip` for Windows. The Linux archives also contain the example systemd unit. On Linux, run the steps below from inside the extracted archive:

```bash
tar -xzf obsync_X.Y.Z_linux_amd64.tar.gz      # or _arm64
cd obsync_X.Y.Z_linux_amd64
sudo install -m 0755 obsync /usr/local/bin/obsync
sudo install -m 0644 deploy/systemd/obsync.sysusers /usr/lib/sysusers.d/obsync.conf && sudo systemd-sysusers
sudo install -d /etc/obsync
sudo cp deploy/systemd/obsync.env.example /etc/obsync/obsync.env      # edit it
sudo cp deploy/systemd/obsync.service /etc/systemd/system/
sudo systemctl enable --now obsync
# Accounts are created as the service's user, with the service's settings: the
# unit's data directory, then the env file (readable only by root, so root reads
# it and then drops to the obsync user):
sudo sh -c 'set -a; OBSYNC_DATA_DIR=/var/lib/obsync; . /etc/obsync/obsync.env; exec setpriv --reuid=obsync --regid=obsync --init-groups obsync admin user create --username alice'
```

Put a reverse proxy with TLS in front of it (the compose example's `Caddyfile` is a few lines). The server itself speaks plain HTTP on `OBSYNC_LISTEN` (default `:8080`; the systemd unit binds `127.0.0.1:8080`). With the proxy on the same machine, set `OBSYNC_TRUSTED_PROXIES=127.0.0.1,::1` in `/etc/obsync/obsync.env`, so that rate limits see each client's own address instead of the proxy's.

- On macOS and Windows, run `obsync serve` under the service manager you use (launchd, a Windows service wrapper); only the systemd unit ships. Set `OBSYNC_DATA_DIR` (or `data_dir`) and `OBSYNC_LISTEN` as on Linux. obsync makes its data folder private on Unix systems (macOS included). On Windows, new files inherit the folder's ACL, so give the data folder an ACL that only the service's account can read.

### Managing accounts and devices

`obsync admin` runs against the same data as the server (prefix it with `docker compose run --rm obsync` or `sudo -u obsync env OBSYNC_DATA_DIR=/var/lib/obsync` as above):

| Command | What it does |
|---|---|
| `admin user create --username NAME [--quota-bytes N]` | Creates an account; the password is read from the terminal or standard input |
| `admin user list` | Lists accounts |
| `admin user set-password --username NAME [--revoke-devices]` | Sets a new password. Signed-in devices stay signed in unless `--revoke-devices` signs them all out (do that after a suspected compromise) |
| `admin user totp status --username NAME` | Says whether the account has two-step sign-in on, and how many recovery codes are left |
| `admin user totp disable --username NAME` | Turns two-step sign-in off, for a user who lost the authenticator and the recovery codes. Signed-in devices stay signed in |
| `admin device list --username NAME` | Lists the account's devices, when they were last seen and whether they are revoked |
| `admin device revoke --username NAME (--id DEVICE_ID \| --all)` | Signs one device, or all of them, out for good |
| `admin maintenance run [--as-of TIME]` | Runs one pass of history pruning, trash purge and chunk cleanup now, or as if the time were `TIME` (RFC 3339, e.g. `2027-01-31T00:00:00Z`). The server runs the same pass every `OBSYNC_JOBS_INTERVAL_MINUTES` under a lease; while its pass (or an export) runs, this one is refused and says until when the lease holds. It also removes stale blob temp files, but leaves the daily sweep for orphaned blob files to the server (see [Orphaned blob files](#orphaned-blob-files)) |
| `admin user delete --username NAME --yes` | Deletes the account with all its vaults and their history. Without `--yes` it only says what it would delete. It cannot be undone |
| `admin export --out DIR [--copy] [--wait 2m]` | Writes a backup the server can start from, while the server runs (see [Backups](#backups)) |
| `admin export --prune DIR --keep N` | Removes all but the newest `N` exports in `DIR` (only folders with a `MANIFEST.json`). Each is renamed to `.pruning-NAME` before it is deleted, so a removal that fails part-way never leaves a gutted export under its own name; the next prune removes any `.pruning-*` folder it finds |

#### Backups

`obsync admin export --out DIR` writes a consistent copy of the database to `DIR/meta.db` and places every chunk it lists in `DIR/blobs/`, then writes `DIR/MANIFEST.json` (server version, time, counts and bytes). It runs next to a running server: it holds the maintenance lease, so no pruning or chunk cleanup deletes anything until it is done (it waits up to `--wait` for a pass already running). `DIR` must be new or empty.

- Chunk files are never changed once written, so they are **hard-linked** into the export: it is instant and takes no space until the live chunk is deleted. Deleting an export never touches the live data. On another filesystem, or with `--copy`, they are copied.
- Exit status 0 is success, 1 a failure (nothing is left behind), and **3** means the export is complete but some chunks were already missing from the live store; `MANIFEST.json` lists them.
- Only a local database (`file:`) can be exported; back up a `libsql://` database on its own server. Do not run `admin user delete` during an export (its chunks would show as missing).
- An export holds the account data (password and token hashes, encrypted notes): copy it off the machine (`tar`, `rsync`, restic) to somewhere as private as the server.
- To restore, stop the server, point `OBSYNC_DATA_DIR` (or the volume) at the export (and `OBSYNC_BLOB_FS_DIR` at its `blobs` folder if you set that variable), and start it. Devices notice the server went back in time and upload what they have that is newer.
- To try a restore (a drill) next to the running server, also point `OBSYNC_BLOB_FS_DIR` at the export's `blobs` folder. If it still points at the live blob folder, the export's database names none of the chunks uploaded since the export. The drill server records those as orphaned (and logs `found blob files no chunk names` with their count), but deletes them only once a client has uploaded or committed a change through it since, and it has run for a day. So never connect a client to a drill that uses the live blob folder.

```bash
obsync admin export --out /var/lib/obsync/export/$(date +%F)
obsync admin export --prune /var/lib/obsync/export --keep 3
```

#### Orphaned blob files

A blob file that no chunk names takes space and nothing reads it. Such files are left when deleting a blob fails after its chunk was removed (chunk cleanup, `admin user delete`), or when the server stops between writing an upload's blob and recording its chunk. Once a day (per database, recorded in it, so restarts do not each sweep), the server's maintenance pass walks the blob directory, then (`admin maintenance run` never does this):

- It considers only files last written more than `OBSYNC_GC_GRACE_HOURS` ago (at least one hour) whose name has the shape the server gives chunk blobs. Nothing else in the directory is touched.
- It does nothing while the database has no chunks at all (that looks like the wrong database, not like every blob being orphaned), and logs a warning.
- A file no chunk names is first only **recorded** as a candidate in the database (at most 10,000 at a time). The same server process deletes it in a later sweep only if all of these hold:
  - that sweep is at least 24 hours, and at least `OBSYNC_GC_GRACE_HOURS`, after the one that recorded it;
  - the process itself has run that long (by its monotonic clock, so setting the system clock forward does not hurry it);
  - a client has uploaded or committed a change in this database since the file was recorded (downloading does not count), and since the process's first sweep: the latest such change must be later than the one that sweep saw, so a database copied from a host whose clock is ahead does not pass for one in use;
  - no chunk names it when checked again right before the delete.

  A candidate held back by the second or third rule stays recorded, and the sweep logs `held back deleting orphaned blobs` at INFO with the reason. A candidate another process recorded starts its wait over. So a process that runs for less than a day, or a database no client sends changes to (a restore drill, an idle server), never deletes one, and a server restarted more often than daily never reclaims them.
- One sweep deletes at most 10,000 files. More than 100 deletes or found files, or reaching a cap, is logged as a warning; `obsync_maintenance_orphan_blobs_deleted_total` counts the deletes.

### Configuration

Settings come from environment variables (or a YAML file named by `OBSYNC_CONFIG` or `--config`; variables win). Nothing needs to be set for a single-node setup besides how it is reached.

| Variable | Default | Meaning |
|---|---|---|
| `OBSYNC_LISTEN` | `:8080` | Address the HTTP server listens on |
| `OBSYNC_DATA_DIR` | `/data` | Folder for the database and the encrypted chunks. obsync keeps it private (mode 0700, files 0600) |
| `OBSYNC_DATABASE_URL`, `OBSYNC_DATABASE_AUTH_TOKEN` | `file:` in the data folder, none | The metadata database, a local SQLite file. Remote databases (`libsql://`, `http://`, `https://`) are reserved for clustered mode and are not supported yet: the server refuses to start with one |
| `OBSYNC_DATABASE_SYNCHRONOUS` | `full` | How hard the database pushes each write to disk. `full` makes every accepted change survive a power cut. `normal` makes bulk uploads much faster (one disk flush per checkpoint instead of per write) and cannot corrupt the database, but a power cut or kernel crash of the host can lose the last few accepted changes; every device then treats the server as restored from a backup, keeps its own edits and uploads them again. A crash of obsync alone loses nothing. Local database file only |
| `OBSYNC_TRUSTED_PROXIES` | none | Reverse proxies (addresses or CIDRs, comma separated) whose `X-Forwarded-For` is believed. Without it, every client appears to come from the proxy's address |
| `OBSYNC_DEFAULT_QUOTA_BYTES` | 10 GiB | Storage per account (unique chunks plus kept history) |
| `OBSYNC_MAX_FILE_SIZE_BYTES` | 2 GiB | Largest file the server accepts. The plugin itself syncs files up to 256 MiB |
| `OBSYNC_HISTORY_DAYS` | 30 | Days a replaced version is kept (0: no age limit) |
| `OBSYNC_HISTORY_MAX_VERSIONS` | 0 | Versions kept per file (0: no limit) |
| `OBSYNC_TRASH_DAYS` | 30 | Days a deleted file can be restored |
| `OBSYNC_GC_GRACE_HOURS` | 24 | How old an unused chunk must be before it is removed. A blob file no chunk names must be this old before it is even recorded as orphaned, and is removed at least this long, and at least a day, after that (see [Orphaned blob files](#orphaned-blob-files)) |
| `OBSYNC_JOBS_INTERVAL_MINUTES` | 60 | How often history pruning and chunk cleanup run |
| `OBSYNC_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |
| `OBSYNC_RATE_LIMIT_DEVICE_RPS`, `_BURST`, `OBSYNC_RATE_LIMIT_IP_RPS`, `_BURST` | 100 / 1000, 1 / 10 | Request limits per device and per address (0 turns one off) |
| `OBSYNC_METRICS_LISTEN` | none (off) | Address (`host:port`, e.g. `:9090`) of a second listener that serves Prometheus metrics at `/metrics`. Keep it off the public route: scrape it from inside your network (see [Metrics](#metrics)) |
| `OBSYNC_PROFILING` | `false` | `true` also serves Go's pprof endpoints at `/debug/pprof/` on the metrics listener, for a continuous profiler such as Pyroscope or Alloy. Needs `OBSYNC_METRICS_LISTEN` (it is an error without one). The main listener never serves them (see [Profiling](#profiling)) |

#### Metrics

With `OBSYNC_METRICS_LISTEN` set, `GET /metrics` on that address returns Prometheus text. The main listener never serves it. No metric is labelled with a user, vault, device or path:

- `obsync_build_info{version}`, `obsync_websocket_connections`, `obsync_go_goroutines`, `obsync_go_heap_inuse_bytes`
- `obsync_commits_total{result}` (`ok`, `conflict`, `stale_epoch`, `missing_chunk`, `invalid`), `obsync_chunk_uploads_total`, `obsync_chunk_upload_bytes_total`, `obsync_chunk_downloads_total`, `obsync_quota_refusals_total`
- `obsync_logins_total{result}` (`ok`, `failed`, `locked`), `obsync_rate_limited_total{limiter}` (`device`, `ip`, `bad_token`, `login`)
- `obsync_maintenance_runs_total{result}` (`ok`, `failed`, `skipped_lease`), `obsync_maintenance_last_success_timestamp_seconds`, `obsync_maintenance_versions_pruned_total`, `obsync_maintenance_files_purged_total`, `obsync_maintenance_chunks_deleted_total`, `obsync_maintenance_orphan_blobs_deleted_total`
- counted at each scrape from the database: `obsync_users`, `obsync_vaults`, `obsync_devices_active`, `obsync_storage_used_bytes` (left out of a scrape whose query fails, counted in `obsync_scrape_errors_total`)

A useful alert: `time() - obsync_maintenance_last_success_timestamp_seconds > 3 * 86400` (maintenance has not succeeded for three days).

#### Profiling

With `OBSYNC_PROFILING=true` (and `OBSYNC_METRICS_LISTEN` set), the metrics listener also serves Go's [pprof](https://pkg.go.dev/net/http/pprof) endpoints under `/debug/pprof/`: CPU, heap, goroutine, mutex and block profiles, for `go tool pprof` or a continuous profiler. Mutex and block sampling is turned on with it, at rates cheap enough to leave on. Profiles show goroutine stacks and allocation sites, so keep that listener as private as the metrics: the main listener never serves them.

`deploy/systemd/obsync.env.example` lists the rest, with comments. `obsync health` checks the server's own `/readyz` (it is what the container's health check runs). `obsync migrate` applies database migrations and exits; `obsync serve` does it by itself on start.

## Install the plugin

The plugin needs Obsidian 1.8.7 or newer. It is not in Obsidian's community list yet. Until it is, install a release by hand:

1. Download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/jfms7s/obsidian-sync/releases/latest).
2. Put them in `<your vault>/.obsidian/plugins/obsync/` (the folder is hidden; create it if needed). On a phone, use your file manager or a sync tool to put the folder in the vault's `.obsidian/plugins/`.
3. In Obsidian, open **Settings → Community plugins**, turn on community plugins, and enable **Obsync**.

Releases after 0.1.0 carry signed build provenance for every file and for the image, so you can check that a file was built by this repository's release workflow from the tagged commit (needs the [GitHub CLI](https://cli.github.com)):

```bash
gh attestation verify main.js --repo jfms7s/obsidian-sync
```

Or install beta releases with the [BRAT](https://obsidian.md/plugins?id=obsidian42-brat) plugin, pointing it at `jfms7s/obsidian-sync`.

### Set up the first device

Open **Settings → Obsync** and follow the steps:

1. **Sign in** with the server address, the account name and the password the administrator gave you.
2. **Choose an encryption passphrase**: at least 4 words or 16 characters, and not your account password. Four or more random words (diceware) work well. Creating the keys takes a few seconds, longer on a phone.
3. **Write down the 24 recovery words.** They are shown only now.
4. **Create the vault** on the server, or choose one that already exists.
5. **Choose what not to sync** (for example `.venv/` or `node_modules/`), then **Start syncing**. Nothing is uploaded or downloaded before this step. Files that are in this vault and not on the server are then uploaded.

### Add another device

Sign in with the same account, **unlock** with the passphrase (or the recovery words), choose the vault and what not to sync on this device. The new device may already hold a copy of the vault (a git clone, a copied folder). A file that equals the server's, or an older version the server still keeps, is brought up to date, which includes deleting a file that was deleted in the vault since. For any other difference the server's version keeps the name and this device's is saved next to it as one conflict copy, so notes on your other devices do not change. For a clean start, begin with an empty vault folder.

### Using it

- The status bar shows *synced*, *syncing*, *offline*, *sync error*, *sync stopped* or, before the setup is finished, *not set up*. On a phone there is no status bar: the settings tab and the notices show the state. The ribbon button only starts a sync (**Sync now**).
- **Show history of the current file** (command palette, or the file's menu) lists the versions, compares one with the file as it is now, and restores it. **Restore a deleted file** lists what was deleted, grouped by the device that deleted it and when; **Restore all** brings back a whole group with one confirmation (the undo for a large deletion that reached every device), skipping and listing any file that exists again or whose name is taken.
- The settings tab shows the account's **storage** against its quota ("Storage: 512 MB of 10 GB used": encrypted chunks of every vault the account owns, history and deleted files included) and, when the account owns more than one vault, this vault's share. It refreshes after a sync, at most once a minute while the tab is open.
- **Ignored files** in the settings are patterns of files and folders this device does not sync, one per line (`Private/`, `*.pdf`, `drafts/**/*.md`). `.trash/`, `.git/`, the vault's configuration folder (except the settings files below) and operating-system junk files are never synced. A new rule stops syncing the files it matches but leaves the copies already on the server and on other devices; when you save rules (either list) that match files this device already synced, the settings tab names them with their size and offers **Remove from server**. Confirmed, it deletes them on the server as if they were deleted here: this device keeps its copies, other devices move theirs to the trash unless they ignore the files too, and the server keeps them in its deleted files for the trash period. Removing the rule later uploads this device's copies again.
- **Ignored on every device** keeps rules for all devices in `.obsyncignore` at the vault root. It is an ordinary file that syncs like a note, so a rule written once applies everywhere; Obsidian hides dot-files, so the settings tab edits it (any text editor works on a desktop). A device ignores the union of the built-in list, the configuration folder, `.obsyncignore` and its own list: it can add rules, never un-ignore one from the file. A new device applies the vault's `.obsyncignore` before anything else arrives; a changed file applies at the next sync, and removing a rule brings the matching files back. The syntax is the same as the device list: one pattern per line, `#` comments, a trailing `/` for folders, `*`, `?` and `**`; negation (`!`) and character classes (`[...]`) are not supported, and lines that use them are skipped (the settings tab lists them) while the rest applies. No rule ever matches `.obsyncignore` itself. `.gitignore` files are not read.
- Files deleted by another device are moved the way Obsidian's **Files and links → Deleted files** setting says (system trash by default). The server keeps the content for the history view either way.

### Away from home

Keep the server private and reach it over a VPN into the network it runs on (your router's or NAS's VPN server, WireGuard, or Tailscale with a subnet router). No port forwarding to the server is needed, and every device keeps the same server address:

- The VPN must route to the server and resolve its name, for example by handing out your network's DNS server or a split-DNS rule for the server's domain.
- Keep the HTTPS name and its certificate: the plugin refuses plain `http://` except on `localhost`, so a bare IP address does not work.
- When the VPN drops and comes back, the plugin reconnects and catches up by itself.

Exposing the server to the internet is not recommended. If you do, turn on [two-step sign-in](#two-step-sign-in) for every account, and make sure the reverse proxy passes each client's own address (`OBSYNC_TRUSTED_PROXIES`); otherwise clients share the per-address rate limits and one of them can lock the others out. Password attempts (sign-in, and re-entering the password to replace keys or change two-step sign-in) are limited per account and client address, 5 and then one a minute, so wrong guesses from one address do not lock the owner out elsewhere; and per account across all addresses, 50 and then one every 30 seconds, which bounds guessing spread over many addresses. Someone guessing from three or more addresses at once can keep that account-wide limit spent, but it does not lock the owner out: an address that signed in to the account in the last 30 days skips it (its own limit of 5, then one a minute, still applies), and a device already signed in re-enters the password under its own limit of 10, then one every 2 minutes, instead. A sign-in on a new device from an address the account has not used in 30 days still waits until the guessing stops. These limits are kept in memory, so a restart clears them, along with the list of known addresses. A VPN that translates its clients to one address has the same effect on those limits, which only matters with many devices.

### Two-step sign-in

An account can ask for a code from an authenticator app (any app that supports TOTP, such as Aegis, 2FAS, Google Authenticator or 1Password) as well as the password, whenever a device signs in:

1. In **Settings → Obsync → Two-step sign-in**, enter the account password and choose **Set up**.
2. Open the set-up link on the device that has the authenticator app, or type the key into the app. Enter the code the app shows and choose **Turn on**.
3. Save the ten recovery codes somewhere safe. Each one signs a device in once if the app is lost. They are shown only then; **New recovery codes** (password and a code) replaces them.

Devices signed in already stay signed in. A new sign-in asks for the code after the password. **Turn off** needs the password and a code or a recovery code. If both the app and the recovery codes are lost, the server's administrator can turn it off: `obsync admin user totp disable --username NAME`.

For operators: a server older than this feature still starts on the newer database, but it does not ask for the code. Do not roll the server back past the release that added two-step sign-in while accounts use it.

### Good to know

- **Mobile apps sync only while Obsidian is open.** iOS and Android suspend apps in the background. When you come back, the plugin compares everything with the server.
- **Edits made while Obsidian was closed** (with another editor, or by `git`) are picked up when it starts, or within seconds by [obsync-cli](#sync-without-obsidian-obsync-cli) running on that machine.
- **Obsidian settings** (settings tab, off until you turn it on on each device) syncs Obsidian's own settings files between the devices that turn it on: by default every core file (`app.json`, `appearance.json`, `hotkeys.json`, `core-plugins.json`, `community-plugins.json`), except that a phone or tablet keeps its own appearance; each can be turned off per device, and a file a device does not sync keeps that device's own copy. A community plugin's settings (`plugins/<id>/data.json`) sync only for the plugins you tick: some plugins keep API keys or paths that only fit one device there. Plugin code, themes, CSS snippets, the workspace layout and Obsync's own folder are never synced, so a plugin listed in `community-plugins.json` only loads on a device where it is installed. Settings files arrive on disk and Obsidian uses them after a restart (a notice says so). Changes are found within 30 seconds; two devices changing the same setting at once keep the one that reached the server first, and changes to different settings are merged (no conflict copies in the config folder). Devices only exchange settings when their config folder has the same name (Obsidian's "Override config folder" setting gives it another one).
- A file larger than 256 MiB is skipped, with a notice.
- If the server is restored from an older backup, devices notice it, keep their newer edits, and upload them again. A copy of the older text is saved next to a file that now differs.

## Sync without Obsidian (obsync-cli)

`obsync-cli` is the plugin's sync engine without Obsidian: one more device on your account that syncs a vault folder on a desktop or server. Run it as a service and files that other programs write into the folder (an editor, a script, an AI agent in a terminal) reach your other devices within seconds, even while Obsidian is closed. Edits from your other devices land in the folder the same way.

It needs Node 22.12 or newer. The account's encryption keys must already be set up in Obsidian (the CLI unlocks them; it does not create them).

### Install it

Download `obsync-cli.mjs` from the [latest release](https://github.com/jfms7s/obsidian-sync/releases/latest) (it is one file, with everything it needs inside), check it, and put it somewhere stable:

```bash
gh attestation verify obsync-cli.mjs --repo jfms7s/obsidian-sync
install -D -m 0755 obsync-cli.mjs ~/.local/lib/obsync/obsync-cli.mjs
```

Or build it from a checkout with `make cli-build` (it lands in `plugin/dist/obsync-cli.mjs`). Below, `obsync-cli` stands for `node ~/.local/lib/obsync/obsync-cli.mjs`.

### Set it up

```bash
obsync-cli login --server https://sync.example.com --username alice --device-name "desktop (cli)"
obsync-cli unlock                      # the encryption passphrase; --recovery for the 24 words
obsync-cli vaults                      # lists the vaults with their ids
obsync-cli vaults --choose 3f2a…       # the one this folder is a copy of
obsync-cli sync --vault-dir ~/Documents/Vault --init --once
```

The password and the passphrase are typed with echo off. A script can pass them on a file descriptor instead (`--password-fd 3 3<password-file`, `--passphrase-fd`); they are never accepted as arguments.

If the account has two-step sign-in on, add `--totp CODE` with the current code from your authenticator app. Login is the only step that needs it: the device token it gets keeps working, so the service below runs with no code. An authenticator code expires within about a minute and the server accepts each code once, which is why it may be an argument. A recovery code stays valid until a login spends it, so give it on a file descriptor instead, as the password is: `--totp-fd 4 4<recovery-code-file`, or `--totp-fd 4 4<<<"CODE"` with a leading space so the shell keeps it out of its history. As an argument it is readable by any user on the machine while the login runs, and left in your shell history if the login fails. Without a code such a login stops with a message asking for it, and a wrong code is answered as a wrong password is; both count against the login limit.

The first `sync` of a folder needs `--init`. It ties this login to that folder, and every later run refuses any other folder, so a typo cannot upload the wrong one. As when you add a device in Obsidian, a folder that already holds the vault is brought up to date with the server's copy, with a conflict copy of each file that differs from every version the server keeps; for a clean start, use an empty folder.

### Run it as a service

`sync` without `--once` keeps running: it watches the folder and listens to the server, like the plugin. `deploy/systemd/obsync-cli.service` is a systemd user unit for it:

```bash
install -D -m 0644 deploy/systemd/obsync-cli.service ~/.config/systemd/user/obsync-cli.service
# edit ExecStart: the path of node, and --vault-dir
systemctl --user daemon-reload
systemctl --user enable --now obsync-cli
journalctl --user -u obsync-cli -f
loginctl enable-linger "$USER"         # optional: keep it running while you are logged out
```

`obsync-cli status` shows the account, the vault, the folder, whether the daemon runs and what it is doing, and recent warnings. Exit codes: 0 ok, 1 error, 2 when a person must act: log in, unlock, choose a vault, or check the folder (the first sync needs `--init`; the folder is missing, empty although files were synced from it, or not the one this login syncs). The unit does not restart on 2. For a timer or cron job instead of a service, use `sync --once`.

### Only some folders

A machine that needs only part of the vault (an agent that works in `Projects/` and nothing else) can sync just those folders. Pass `--only` with `--init`, once per folder (the flag repeats):

```bash
obsync-cli sync --vault-dir ~/Documents/Vault --init --once --only Projects/ --only Journal/2026/
```

- The list is stored with the folder, so later runs take no `--only`. A run that names a different list is refused with exit code 2, and so is `--only` on a state that already holds file records. To change the list, start from a new folder; `vaults --choose` with another vault also clears the stored list.
- Nothing outside the listed folders is downloaded, uploaded or deleted. Files elsewhere on the server stay there; files you put elsewhere in the local folder stay local.
- Moving or renaming a file from a listed folder to a folder outside the list deletes it on the server and on every other device (it goes to the server's trash); the moved copy stays only on this machine.
- Inside them, `.obsyncignore` and the default skips (`.trash/`, `.git/`, junk files) apply as usual.
- While syncing, the CLI prints no file or folder paths, so a log does not reveal what the vault holds. `status` and `deletions` may show them.
- The vault root gets a `.obsync-cli-only` file listing the folders, one per line, so a person or a program can see that this copy is partial.

### Run it in a container

Each release also publishes `ghcr.io/jfms7s/obsync-cli:X.Y.Z` (amd64 and arm64; `X.Y` follows the latest patch, `latest` the latest release). It runs `obsync-cli` as user 1000, with the state in the `/state` volume (`XDG_STATE_HOME=/state`) and the vault where you mount it. Pin a release rather than following `latest`. Check the image like the other files:

```bash
gh attestation verify oci://ghcr.io/jfms7s/obsync-cli:X.Y.Z --repo jfms7s/obsidian-sync
```

The arguments after the image name are the commands above. The vault folder you mount must be writable by uid 1000. `docker run` does not pass extra file descriptors into the container, so give `--password-fd` and `--passphrase-fd` a mounted secret file and let a shell open it:

```bash
IMG=ghcr.io/jfms7s/obsync-cli:X.Y.Z
RUN="docker run --rm -v obsync-state:/state -v $PWD/secrets:/run/secrets:ro -v $HOME/Vault:/vault"
$RUN --entrypoint sh $IMG -c 'exec node /app/obsync-cli.mjs login --server https://sync.example.com --username alice --device-name "agent (cli)" --password-fd 3 3</run/secrets/password'
$RUN --entrypoint sh $IMG -c 'exec node /app/obsync-cli.mjs unlock --passphrase-fd 3 3</run/secrets/passphrase'
$RUN $IMG vaults --choose 3f2a…
$RUN $IMG sync --vault-dir /vault --init --once
docker run -d --name obsync-cli -v obsync-state:/state -v $HOME/Vault:/vault $IMG sync --vault-dir /vault
docker run --rm -v obsync-state:/state $IMG status
```

In an orchestrator, mount the password and passphrase as secret files the same way. Keep the `/state` volume: it holds this device's keys (see below), and without it the container has to log in again. `status` and the other commands exit as described above, including 2 when a person must act, so a restart policy on the long-running container will loop on 2.

### With Obsidian on the same folder

Obsidian's plugin and the CLI on one folder would each take the other's writes for new edits. So they take turns: while Obsidian syncs the folder, its plugin keeps a heartbeat file in its own folder (`.obsidian/plugins/obsync/active`, rewritten every 30 seconds), and the daemon pauses within 10 seconds, after the sync round it is in. It resumes within about 10 seconds after Obsidian closes, or about 100 seconds if Obsidian was killed (the heartbeat then has to go stale), with a full comparison of the folder and the server. If your vault's configuration folder is not `.obsidian`, pass `--config-dir`.

### Good to know

- **The state directory holds this device's keys.** It is `~/.local/state/obsync-cli/default/` (mode 0700; `$XDG_STATE_HOME` moves it, `--name` keeps several apart, `--state-dir` sets it), with the session token and the unlocked keys: the same secrets the plugin keeps in Obsidian's database on that machine. Keep it out of backups you do not trust. `obsync-cli logout` revokes the device on the server and deletes the state (if the server cannot be reached, it says so and deletes the state anyway: then remove the device from another one).
- **Deleted files go to the folder's `.trash/`** (never synced), like Obsidian's "Move to Obsidian trash" setting; `--no-trash` deletes them for good. The server keeps the content for the history view either way.
- **A large deletion waits for you.** If more than 50 files and a fifth of the vault disappear from the folder at once (an unmounted disk, a wrong `git checkout`), the deletion is held instead of reaching your other devices. `obsync-cli deletions` lists it; `--release` deletes the files everywhere, `--restore` brings them back here.
- **Symbolic links are not synced** (a link to a file is reported as a failed file, never as a deletion), and nothing is read or written through a linked folder.
- The same files are skipped as in Obsidian: `.trash/`, `.git/`, operating-system junk files, and whatever the vault's `.obsyncignore` lists. The configuration folder is left alone entirely: **Obsidian settings** sync only between Obsidian devices that turn it on, never through obsync-cli.
- One process at a time per state: `login`, `unlock`, `vaults --choose`, `deletions --release`/`--restore` and `logout` are refused while the daemon runs; stop it first (`systemctl --user stop obsync-cli`).
- **A folder that is gone or empty is not taken for deleted files.** If the folder's disk is unmounted while the daemon runs, it retries until the folder is back; at start, a missing folder, or an empty one from which files were synced, stops it with exit code 2.

## Troubleshooting

| What you see | What to do |
|---|---|
| "Cannot reach the server" | Check the address and your connection. The address must start with `https://` unless it is `localhost`. |
| "That passphrase does not unlock the account keys" | The passphrase is case-sensitive. Use the 24 recovery words if you forgot it. |
| "This device was removed from your account" | Sign in again (**Settings → Obsync**). The device list on a signed-in device shows and removes devices. |
| A `(conflict …)` file appears | Two devices changed the same lines, or a new device was linked with a different copy of the file. Compare the two files, keep what you want, delete the copy. |
| A file keeps its old content on one device | Check **Ignored files** on that device, and the status bar for an error. **Sync now** compares everything with the server. |
| Rate limit errors behind a proxy | Set `OBSYNC_TRUSTED_PROXIES` to the proxy's address, so clients are told apart. |

## Development

```
proto/     Protobuf schema; Go and TypeScript code are generated from it (buf)
server/    The Go server (module github.com/jfms7s/obsidian-sync/server)
plugin/    The TypeScript plugin: src/ (engine and shell), cli/ (obsync-cli, Node only), test/, lint/ (Obsidian's lint rules)
deploy/    Compose stack with Caddy, systemd units (the server, and obsync-cli as a user unit)
scripts/   Release checks
```

You need Go (the `go.mod` pins the toolchain), Node 22.13 or newer (`.nvmrc`; the plugin tests use `node:sqlite`, which 22.12 still keeps behind a flag, and on an older Node they fail with "Cannot find native binding"), and, for `make test` only, a C compiler: the server is pure Go and builds without one, but Go's race detector needs cgo.

```bash
make tools            # buf, protoc-gen-go, golangci-lint into ./bin, and npm ci
make check            # Go tests (-race) and vet, all linters, plugin typecheck, unit and server tests, plugin build
make ci-local         # make check plus the rest of CI's checks: generated code and vectors up to date, buf breaking, script tests, bundle check
make convergence      # the random multi-device suite (not part of make check): CONVERGENCE_SEEDS=1000 for the full run
make plugin-install VAULT=~/vaults/test    # build and copy the plugin into a vault
make cli-build        # plugin/dist/obsync-cli.mjs, the headless client
make docker-build     # image for this machine
```

Dependabot proposes grouped updates every week for the workflows' actions, the images, the Go modules and both npm packages, and CI runs `govulncheck` on the server.

The plugin tests start the real `obsync` server; the convergence suite runs three simulated devices through 60 random operations per seed (edits, edits made while a sync cycle is running, renames, deletes, going offline, crashes, server backups and restores, server maintenance passes (history pruning, trash purge, chunk collection) on a server with very short retention, case-only renames, folder and file clashes, one device with whole-second mtimes in a third of the seeds) and checks that every device ends with the same vault and that no edit is lost. CI runs 100 seeds on every push, 1,000 before every release, and 1,000 new seeds every night. A failing seed prints its whole history and can be replayed with `CONVERGENCE_SEED=<n> make convergence`.

Releases are made by pushing a tag `X.Y.Z` that matches `manifest.json` (no `v`): the release workflow runs 1,000 convergence seeds, builds the binaries, the plugin files, `obsync-cli.mjs` and the multi-arch images (`obsync`, the server, and `obsync-cli`), and publishes them together. The tagged commit must be on `main`, or the release stops before anything is built, and `latest` only ever moves to the highest release tag on `main`.

## Mutation testing

[Gremlins](https://gremlins.dev) v0.7.0 mutates the server's Go code and checks that the tests notice. Config: `server/.gremlins.yaml`; run it from `server/`, where `go.mod` is. The plugin is not mutated yet.

- **Scope:** the core server packages: `internal/api`, `auth`, `blob`, `bus`, `hub`, `jobs`, `store`, `syncsvc`, `vaultsvc` and the small helpers they use (`apperr`, `clientip`, `ids`, `limits`, `ratelimit`). The whole module took over 45 minutes locally, so these are left out: `cmd/` (the `obsync` and `vectorgen` entry points), `internal/admin` (the operator CLI), `internal/app` (wiring), `internal/config` (config parsing) and `internal/metrics` (the Prometheus exposition), as well as `internal/gen/` (generated protobuf code) and the shared test helpers in `internal/store/storetest` (test code in all but file name). `exclude-files` takes regexes matched against paths from `server/`, not globs. The scope is written in three places that must stay in sync: `server/.gremlins.yaml`, the `paths:` list and the changed-files filter in `.github/workflows/mutation.yml`.
- **Run it locally** (Gremlins 0.7.0 needs Go 1.27 to build; `GOTOOLCHAIN=auto` fetches it):

  ```bash
  GOTOOLCHAIN=auto go install github.com/go-gremlins/gremlins/cmd/gremlins@v0.7.0
  mkdir -p ~/.cache/mutation-tmp
  cd server && TMPDIR=~/.cache/mutation-tmp gremlins unleash --output gremlins.json
  ```

  `gremlins unleash --dry-run` lists the mutants without running them. If coverage fails with `go: no such tool "covdata"`, the Go toolchain that `go.mod` selected was downloaded as a module and lacks that tool; run with another patch release of the same Go, e.g. `GOTOOLCHAIN=go1.27.4`.
- **Score:** Gremlins' *efficacy*, KILLED / (KILLED + LIVED). Timed-out, not-covered and not-viable mutants are left out of it; *mutant coverage* (KILLED + LIVED over all mutants) is printed beside it. Each mutant runs only its own package's tests (`go test -failfast <pkg>`, without `-race`), so code that only another package's tests exercise counts as covered but cannot be killed there. The plugin's server tests do not count either.
- **Baseline** (2026-12-05, `d596b5c`): efficacy **89.80%**, mutant coverage 90.74%. 825 mutants: 669 killed, 76 lived, 4 timed out, 76 not covered, 0 not viable. About 40 minutes locally with 2 workers.
- **Threshold:** `threshold.efficacy: 84` in `server/.gremlins.yaml` (baseline rounded down, minus 5). Below it, `gremlins unleash` exits non-zero.
- **Timeouts:** `timeout-coefficient: 3`, so a mutant's `go test` is stopped after three times the unmutated coverage run and counts as TIMED OUT. The hub, the bus and the jobs runner loop until they are cancelled, and a mutated loop condition can spin forever; this is what stops it. In the baseline, 4 mutants timed out (a TOTP window loop counting down, a zero verify-concurrency limit that blocks every password check, and an error check in the trash purge).
- **CI:** `.github/workflows/mutation.yml`, never a required check. The full run is weekly (Wednesday 05:27 UTC) and on `workflow_dispatch`, and fails below the threshold. On pull requests that touch an in-scope Go file, `gremlins unleash --diff` mutates only the changed lines and reports without failing the PR; a PR that changes only `server/.gremlins.yaml` or the workflow gets a `--dry-run` config check instead.
- **Report:** `server/gremlins.json` (git-ignored) locally; in CI the `mutation-report` artifact (14 days). Survivors worth a test are tracked outside the repo.
- **Equivalent mutants:** mark the line with a `//nomutant:<type>` directive and the reason, e.g. `if n > max { //nomutant:conditionals-boundary n == max behaves the same`. The colon form survives `gofmt`; `//nomutant:all` suppresses every mutator, and the directive on its own line above a function or statement covers all of it. Suppressed mutants show as SKIPPED. To drop a whole file, add it to `exclude-files` with a comment.
- **No network:** the server makes no outbound connections (a remote database URL is refused before any connection), and the tests listen on `127.0.0.1:0` or `httptest`, so a mutant cannot reach a real server.

## License

[MIT](LICENSE)
