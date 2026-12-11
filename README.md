# RT-950 Web (experimental)

A static browser client for compatible RT-950 firmware: inspect the radio, use
its controls and receive tools, collect decoded events and channel observations,
view stored SSTV pictures, listen over USB, and update firmware over the programming
cable. The synthetic demo works without a radio.

[Open the client](https://amirhadzi.github.io/rt950-web/) ·
[Experimental downloads](https://github.com/amirhadzi/rt950-community/releases) ·
[Getting started](docs/getting-started.md) ·
[Web flashing instructions](docs/web-flasher.md) ·
[Client and hosting guide](docs/web-client.md)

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
- Browser updates require an already compatible layout-3 installation.
  **Initial migration from stock firmware requires the native Ferrite Console.**
- Supply a same-radio backup, with original marker and menu-icon files when the
  image overwrites those areas. Backups and selected files remain in the browser;
  the client has no upload service.
- Firmware packages are unsigned unless explicitly shown otherwise. SHA-256
  checks detect changed downloads; they do not establish publisher authenticity.

Before installing, download and extract the source archive attached to your
chosen [firmware release](https://github.com/amirhadzi/rt950-community/releases)
and read its `docs/install-recovery.md`. That archive also supplies the complete
overlay, pinned upstream revision, build tools and verification reports. Its
relative documentation links work after extraction.

Neutral downloads include `tx-bench` (transmit plus diagnostics), `rx-game`
(receive-only with an original synthetic testroom), and experimental station-data
profiles for C4FM or D-STAR/C4FM. The station-data profiles use a 144 MHz clock,
retain analogue transmission and receive digital data without digital voice.
Personal station assets and licensed E1M1 data are not included. Firmware host
tests, build checks and handset observations are distinct from physical browser
validation. See each release's notes for exact hashes, tested features and limits.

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
