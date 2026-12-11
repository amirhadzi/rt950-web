# RT-950 Web (experimental)

A static browser client for compatible RT-950 firmware: inspect the radio, use
its controls and receive tools, collect decoded events and channel observations,
view stored SSTV pictures, listen over USB, and update firmware over the programming
cable. The synthetic demo works without a radio.

[Start here](docs/start-here.md) ·
[Open the client](https://amirhadzi.github.io/rt950-web/#start) ·
[Experimental downloads](https://github.com/amirhadzi/rt950-community/releases) ·
[Getting started](docs/getting-started.md) ·
[Web flashing instructions](docs/web-flasher.md) ·
[Client and hosting guide](docs/web-client.md)

## Choose your next step

| Your situation | Next step |
| --- | --- |
| First visit, or no radio connected | [Open Start here](https://amirhadzi.github.io/rt950-web/#start) and try the synthetic demo. |
| Radio still on stock firmware | Follow [First installation](docs/start-here.md#first-installation-from-stock). The browser installs a reader, saves and verifies the original backup, then installs community firmware. Physical stock-radio validation is pending. |
| Compatible firmware already installed | Follow [Update over USB](docs/start-here.md#update-over-usb), then the detailed flasher guide. |
| Update failed or radio no longer connects | Follow [Recovery](docs/start-here.md#recovery) before attempting another write. |

The v0.3.0-experimental station-data image adds D-STAR and C4FM callsigns, text
and supported position reports. It retains analogue transmission, uses an
experimental 144 MHz processor clock and has no digital speech codec. Live D-STAR
reception remains unverified. The earlier v0.2 C4FM-only and v0.1 bench/game
profiles remain available; read
[Choose a firmware image](docs/start-here.md#choose-a-firmware-image) before selecting one.

Firmware source and releases live in
[rt950-community](https://github.com/amirhadzi/rt950-community). This repository
hosts the web client. The client checks firmware from the community release and
serves verified copies through GitHub Pages. The older downloads in this web
repository remain available for existing links.

**The operator reported successful USB and Bluetooth control on 2026-12-03.**
Physical browser flashing and the newly added media/tool features still need
handset testing. Automated tests use synthetic protocol traffic and files,
including a full update simulation with actual LINK framing. Browser checks
exercise the tools, log, pictures, generated audio, survey, file parsing and
desktop/mobile layouts without connecting or flashing a radio.

## Receive workspace

- Signals levels, pulse timing, Morse, RTTY and PSK31 diagnostics, with shortcuts
  for GPS, repeaters, scope, counter, tone search, ACARS, SSTV and pager/event logs.
- Filterable decoded history and JSON export, bounded to 500 records with age,
  gap and reset metadata.
- Read-only four-slot SSTV gallery, cancellable download and local PNG export.
- USB receive audio and local WAV capture, bounded to five minutes. Stop restores
  the control link; Bluetooth audio is not supported.
- Optional firmware layout drawing, explicitly an approximation rather than a
  pixel-perfect display mirror.

Feature availability depends on the installed firmware. This client update adds
no radio firmware code and does not replace compiled boot artwork or themes.

## Connections and updates

- Use desktop Chrome over HTTPS, or a local preview at `http://localhost`.
  USB control uses Web Serial and the radio's programming cable.
- BT513 Bluetooth LE (`FFE0`/`FFE1`) supports control and telemetry only.
  Firmware flashing requires the cable.
- The separate browser first-install flow handles original stock data. It writes
  a verified backup reader before reading, requires a saved `.fbin` to be reopened
  and verified, then installs community firmware on 4 or 8 MiB radios.
  This new sequence has simulated coverage; physical stock-radio testing is pending.
- Ordinary browser updates still require an already compatible layout-3 installation.
- Supply a same-radio backup, with original marker and menu-icon files when the
  image overwrites those areas. Backups and selected files remain in the browser;
  the client has no upload service.
- Firmware packages are unsigned unless explicitly shown otherwise. SHA-256
  checks detect changed downloads; they do not establish publisher authenticity.

Keep the source archive from your chosen
[firmware release](https://github.com/amirhadzi/rt950-community/releases) with its
firmware package and your private recovery records. Its `docs/install-recovery.md`
contains the native recovery commands. You do not need to build firmware for a
normal browser update. The archive supplies the source, pinned upstream revision,
build tools and verification reports; its relative links work after extraction.

Neutral downloads include `tx-bench` (transmit plus diagnostics), `rx-game`
(receive-only with an original synthetic testroom), and experimental station-data
profiles for C4FM or D-STAR/C4FM. The station-data profiles use a 144 MHz processor clock,
retain analogue transmission and receive digital data without digital voice.
Personal station assets and licensed E1M1 data are not included. Firmware host
tests, build checks and handset observations are distinct from physical browser
validation. See each release's notes for exact hashes, tested features and limits.

## Get help

Report [website, connection or browser-update problems](https://github.com/amirhadzi/rt950-web/issues/new/choose)
or [community firmware and installation questions](https://github.com/amirhadzi/rt950-community/issues/new/choose).
Include what you tried, the error, browser/OS and firmware build ID when available.
Keep backups, PINs, received messages and identifying recordings private.
The [troubleshooting table](docs/getting-started.md#if-something-does-not-work)
and [recovery route](docs/start-here.md#recovery) cover common next steps.

## Local development

Node 24 is the CI runtime; no runtime packages or bundler are required.

```sh
node --test web/test/*.test.mjs
node web/scripts/build.mjs --output out/web-preview
python -m http.server 8080 --directory out/web-preview --bind 127.0.0.1
```

Open `http://localhost:8080`. Use a fresh output directory for each build.
Without a release source, the catalog is empty and the client offers local files.
Optional Playwright checks are in `web/browser-tests/smoke.mjs`; install Playwright
in your development environment, then run the script against the built site.

## Publication boundary

This repository contains the web client, synthetic tests, hosting scripts and
notices. Firmware source is supplied separately as the verified release archive.
`SOURCE-PROVENANCE.json` records the exact source snapshot and SHA-256 of every
exported file. No firmware repository history, radio backups, private profiles,
field recordings or licensed game data are included.

Pages serves only allowlisted static assets. Its release builder checks hashes
and mirrors published neutral firmware to the same origin. No GitHub token is
sent to the browser. The initial prerelease requires the explicitly configured
`experimental` release channel; drafts are never included.

See the [license](notices/LICENSE.md),
[third-party notices](notices/THIRD-PARTY-LICENSES.md) and
[trademark terms](notices/TRADEMARKS.md). This community project is not an official
Radtel product.
