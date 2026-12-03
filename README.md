# RT-950 Web — experimental

A static browser client for compatible RT-950 firmware: inspect the radio, use
its controls, collect sequential channel observations, and update firmware over
the programming cable. The synthetic demo works without a radio.

[Open the client](https://amirhadzi.github.io/rt950-web/) ·
[Experimental downloads](https://github.com/amirhadzi/rt950-web/releases) ·
[Client and hosting guide](docs/web-client.md)

**Browser USB, Bluetooth and physical firmware flashing have not yet been
validated on a handset.** Automated tests use synthetic protocol traffic and
files. The 74 Node tests from 2026-12-03 include a full update simulation with actual
LINK framing. Separate Chromium checks cover the demo, file parsing and desktop
and mobile layouts; they do not execute an installation or establish hardware
operation.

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

Before installing, download and extract the
[firmware source archive](https://github.com/amirhadzi/rt950-web/releases/download/v0.1.0-experimental/rt950-community-reception-source.zip)
and read its `docs/install-recovery.md`. That archive also supplies the complete
overlay, pinned upstream revision, build tools and verification reports. Its
relative documentation links work after extraction.

The two neutral downloads are `tx-bench` (transmit plus diagnostics) and `rx-game`
(receive-only with an original synthetic testroom). Personal station assets and
licensed E1M1 data are not included. The firmware's three-profile build validation
was completed on 2026-12-02; this browser client is new work from 2026-12-03.
Firmware host tests, build checks and handset observations are distinct from
physical browser validation. See the release notes for exact hashes and limits.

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
