# Browser client and hosting

For everyday use, read [Getting started](getting-started.md). For installation,
use the [step-by-step web flasher guide](web-flasher.md). This page covers the
client's limits, packaging and hosting.

This is an experimental static client. It has no application server, account,
cloud database or recording upload. The operator reported successful USB and
Bluetooth control on 2026-12-03. Physical browser flashing and the newly added
media/tool features still need handset validation. Synthetic host and browser
tests do not replace it.

## Receive tools and local media

The client includes receiver controls, sequential survey observations, Signals
diagnostics (levels, pulses, Morse, RTTY and PSK31), and shortcuts to the repeater
finder, GPS, band scope, frequency counter, tone search, ACARS, SSTV and event log.
Availability depends on the installed firmware and its feature profile. Signals
and repeater finding need a hacker build; repeater finding also needs directory
data and a position. Scope readback provides summary measurements, not a full
waterfall. The survey waterfall remains a history of sequential channel readings.

Decoded events can be read, followed while their tab is open, filtered by source
and exported as JSON. The browser retains at most 500 records and reports possible
polling gaps, resets and evictions. Ages are seconds before the browser read, not
UTC reception timestamps. Reconnecting clears prior-device history. Received
messages and any exported recordings remain private local data unless you share
them yourself.

SSTV lists four stored picture slots on layout 3. Downloads are read-only, show
progress, can be cancelled and export as PNG. Finalized partial pictures are
supported; a picture still being received must finish first. Headers are checked
again after transfer to reject an obviously changed slot, but this is not an
atomic snapshot. A full image is about 160 KiB and can take minutes over BLE.

Receive audio uses USB at 230400 baud, 12 kHz mono. Stop the survey before listening.
Audio holds the command link until Stop finishes, pausing controls, polling and
updates. Stop restores the original baud rate and authenticated session; a failed
restore disconnects the client and requires reconnecting. The first five minutes
are retained for WAV export. Missing wire frames insert silence; quiet intervals
are approximate and internal radio drops cannot all be detected. These recordings
are not an exact timing reference. Continuous receive audio and firmware updates
are unavailable over Bluetooth.

The optional firmware drawing is a 240 × 320 layout approximation using browser
fonts and icon boxes. Firmware readback omits bitmap images and some graph
primitives; it cannot verify boot art, the game screen or the physical display.
The demo supplies explicitly synthetic messages, an original generated picture
and a local 440 Hz tone without opening a radio or microphone.

These additions run in the browser and require no firmware flash or additional
MCU space. They do not alter compiled boot artwork or the selected radio theme.

## Using a radio

Use desktop Chrome over HTTPS or a local preview at `http://localhost`. Connect
through the browser's device chooser. A programming cable uses Web Serial; close
other programs holding the port. Browser and operating-system support must be
checked on the actual computer. See Chrome's
[Web Serial documentation](https://developer.chrome.com/docs/capabilities/serial).

Bluetooth control uses BT513 BLE service `FFE0` and characteristic `FFE1`, where
available. It carries control and telemetry only. Bluetooth Classic pairing does
not supply that service, and firmware updates require the programming cable.
Web Bluetooth requires a secure context and explicit device selection. See
[Chrome's Web Bluetooth documentation](https://developer.chrome.com/docs/capabilities/bluetooth).

The ordinary updater accepts a compatible installed layout 3. Original stock
radios use the separate [first-install workflow](start-here.md#first-installation-from-stock),
which creates and verifies the original backup in the browser. That sequence is
covered by simulations; physical stock-radio validation is pending. Before updating, download
the source archive attached to your chosen
[firmware release](https://github.com/amirhadzi/rt950-community/releases),
extract it, and read `docs/install-recovery.md`. Keep the original same-radio
backup, MCU marker and menu icons. Do not confuse completing the MCU transfer
with completing the SPI assets and final restart.

Selected files and device data are processed locally. A backup with a radio UID
must match the handset; a raw backup without a UID relies on explicit operator
confirmation. LINK cannot independently read calibration to prove a raw backup's
ownership. Firmware and backup checks run before writing. The updater checks the
running MCU's exact build ID before writing SPI assets and after the final
restart, reads back each SPI part by CRC, and reports an incomplete update on a
failed stage. Cancellation is disabled once firmware writing begins.

Published images contain neutral community defaults. Personal artwork, station
profiles and licensed game data belong in an operator's local build. The catalog
does not supply them. Unsigned firmware requires explicit acknowledgement.
SHA-256 checks detect corruption and mismatched downloads; they are not digital
signatures or proof of publisher authenticity.

Page loads and catalog downloads make ordinary HTTPS requests to the host.
GitHub Pages records visitor IP addresses for security purposes; the client adds
no analytics or device-data upload service. See
[GitHub's data-collection explanation](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages#data-collection).

## Build and preview

Use Node 24. The client has no runtime dependencies or bundler:

```sh
node --test web/test/*.test.mjs
node web/scripts/build.mjs --output out/web-preview
python -m http.server 8080 --directory out/web-preview --bind 127.0.0.1
```

Choose a fresh output directory. The optional Python server is only for local
preview. Open `http://localhost:8080`; there is no offline service worker. A local
preview with a local firmware file can operate without internet access. Hosted
first visits and downloads need the host; do not rely on incidental browser
caching as an offline installation method.

Optional Chromium checks use `web/browser-tests/smoke.mjs`. Install Playwright in
your development environment; `RT950_PLAYWRIGHT_ENTRY` can point to its module
entry if it is not locally installed. Then run:

```sh
node web/browser-tests/smoke.mjs out/web-preview out/web-browser-checks
```

These checks use synthetic fixtures, accept no device chooser, and open no radio.
Screenshots and test output remain under `out/` and are not published.

The builder copies only runtime HTML/CSS/modules, favicon, optional web manifest,
the three legal notices, generated catalog and verified neutral firmware. It
rejects included symlinks and hard links. Scripts, tests, arbitrary repository
files, local captures and operator inputs are excluded from the Pages artifact.

## Release catalog

Firmware source and the current experimental release are in
[rt950-community](https://github.com/amirhadzi/rt950-community/releases).
The deployed client uses `WEB_FIRMWARE_REPOSITORY=amirhadzi/rt950-community` and
the `experimental` channel. Older firmware assets in `rt950-web` remain available
for existing links.

An offline build produces `{"schema":1,"releases":[]}`. An empty catalog is
honest: it enables local-file use without inventing a released image. To include
published neutral firmware:

```sh
node web/scripts/build.mjs --output out/web-site --github amirhadzi/rt950-community --channel experimental
```

The build process can read `GH_TOKEN`; browser code cannot. Actions uses its
short-lived token with `contents: read`. The token is not forwarded to redirected
binary-storage hosts. Downloads use the
[GitHub release asset API](https://docs.github.com/en/rest/releases/assets).

By default the Pages workflow reads releases from its own repository. The optional
Actions variable `WEB_FIRMWARE_REPOSITORY=OWNER/REPOSITORY` selects another public
repository. Leaving it unset or empty keeps the current source. The build uses a
quoted environment variable; no token is put in browser files. This setting does
not provide access to a private firmware repository.

Each firmware release supplies `manifest.json`, `SHA256SUMS` (or
`SHA256SUMS.txt`) and one or more of these exact filenames:

- `rt950-community-tx-bench-unsigned.ffw`, profile kind `tx-bench`.
- `rt950-community-rx-game-unsigned.ffw`, profile kind `rx-game`.
- `rt950-community-tx-digital-data-144-unsigned.ffw`, profile kind `tx-digital-data-144`.
- `rt950-community-tx-digital-data-dstar-144-unsigned.ffw`, profile kind `tx-digital-data-dstar-144`.

The station-data profiles receive C4FM data, with D-STAR slow data in the
`dstar` profile. Neither decodes digital voice or transmits D-STAR/C4FM.
Analogue transmission remains available. Both use the experimental 144 MHz
clock and are labelled accordingly. Read each release's notes for its tested
features and remaining live reception checks.

The manifest includes `implementation_commit`, `upstream_revision` and `profiles`.
Each selected profile supplies `firmware_name`, `firmware_sha256` and its
16-character hexadecimal `build_id`. The builder verifies the manifest checksum,
manifest/checksum agreement, download sizes and firmware hashes. Invalid metadata
fails the build. A release without a manifest is treated as non-firmware.

Only neutral profiles are mirrored. The raw manifest, source archive, unrelated
profiles and metadata are not copied into the site. The source archive and
notices remain attached to the GitHub release. Checksums share the publisher's
trust boundary and cannot authenticate a malicious publisher.

`stable` excludes drafts and prereleases. `experimental` includes published
prereleases, explicitly labeled as such, alongside stable releases. Drafts are
always excluded. Up to three eligible firmware releases are selected, newest
publication first, from the latest 100 API entries. Metadata is limited to
512 KiB per file and firmware to 4 MiB per image.

`catalog.json` has `schema: 1` and `releases`. Each release contains `tag`, `name`,
`publishedAt`, `prerelease`, `notesUrl` and `assets`. Each asset contains `name`,
`url`, `sha256`, `bytes`, `kind` and `buildId`. URLs are relative paths of the form
`firmware/<tag>/<neutral-filename>.ffw`. The browser validates catalog entries and
downloads from the site's own origin, without GitHub API CORS or a client token.

## Deployment

For a firmware release in another repository, publish the complete release there,
then set `WEB_FIRMWARE_REPOSITORY` in the web repository. Open **Actions > Web
client > Run workflow**, select the reviewed client ref, set `deploy` to `true`
and choose the release channel. Prereleases need `experimental`.

Releases published elsewhere do not trigger this workflow automatically. Run it
again after adding, editing or removing an external firmware release. Changing
the variable alone does not rebuild Pages. **Refresh releases** in the browser
only rereads the deployed catalog.

The [web workflow](../.github/workflows/web-client.yml) tests pull requests and
uploads an offline preview without release credentials. Deployment uses the exact
tested commit. Enable GitHub Pages with **GitHub Actions** as its publishing
source, then set `WEB_PAGES_ENABLED=true`. The initial prerelease needs
`WEB_RELEASE_CHANNEL=experimental`; the default channel is `stable`.

Under **Settings → Environments → github-pages → Deployment branches and tags**,
choose **Selected branches and tags** and add separate rules for branch `main`
and tags `v*`. GitHub may initially allow only `main`. Release-triggered runs use
the release tag as `GITHUB_REF`, even though this workflow checks out the
default-branch client; a branch-only rule therefore blocks their deployment.
Keep the branch rule when adding the tag rule. See GitHub's
[deployment branch and tag rules](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments#deployment-branches-and-tags).

After enablement, pushes to `main` affecting the client/workflow/guide/notices and
published releases deploy. A manual run selects a reviewed `ref`, channel and
`deploy: true`; manual deployment defaults to off. Release events rebuild the
default-branch client rather than requiring old firmware tags to contain it.
Deleting or editing release assets requires a manual deployment to refresh the
catalog. The `github-pages` environment can require review. See
[GitHub's Pages workflow guide](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages).

GitHub Free supports Pages for public repositories; private-repository Pages
requires an eligible paid plan. There is no application-server subscription, but
GitHub's plan, bandwidth, storage and Actions limits still apply. See
[Pages availability](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages)
and [usage limits](https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits).

## Evidence and limits

Firmware validation was completed on 2026-12-02. The source archive contains
`docs/reception-update-verification.md` and `docs/reception-update-handset.md` with
exact implementation IDs, build checks, resource budgets and limited handset
observations. Those reports do not establish browser flashing or reception
performance for every neutral profile.

Client tests dated 2026-12-03 cover synthetic protocol traffic, update failures,
file bounds, package hashes, backup/UID checks, static packaging and a full update
simulation in Node with actual LINK framing. Separate Chromium checks cover demo
behavior, file parsing and desktop/narrow-screen layouts without an installation.
The operator reported successful USB and Bluetooth control on 2026-12-03.
Physical browser flashing, the newly restored tools/audio/picture transfer,
independently matched live decodes, physical display pixels and battery endurance
remain unverified. Public fixtures contain synthetic data only.

The published HTTPS site was checked on 2026-12-03: both hosted neutral packages
passed browser size, structure and SHA-256 validation; installation stayed disabled
without a connected handset and backup. All 140 Node tests and expanded Chromium
checks passed, including every tool shortcut, Signals pages, drawing, log
paging/filter/export, SSTV PNG, generated-tone WAV, audio control exclusion,
real HTTP gzip downloads, survey/export, disconnect cleanup and all six tabs at
390 pixels. The build now versions the whole local asset graph with one content
hash to avoid loading incompatible cached exports. Reload an already-open client
after a deployment. No physical radio was opened or flashed by these checks.
