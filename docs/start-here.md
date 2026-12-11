# Start here: your Radtel RT-950 Pro

Choose the route that matches your radio. You do not need to build firmware to
use a published download.

| Your situation | Start here |
| --- | --- |
| You want to look around first | [Explore RT950 Web](https://amirhadzi.github.io/rt950-web/#start), then choose **Try the demo**. It does not connect to a radio. |
| The radio still has its original stock firmware | [First installation](#first-installation-from-stock), including a browser-created backup. |
| Compatible community firmware is already installed | [Update over USB](#update-over-usb). The compatibility check must pass before writing. |
| An update failed or the radio no longer connects | [Recovery](#recovery). Keep the error and your original backup. |
| You are unsure which firmware is installed | Check the handset's About screen. [Ask the community](https://github.com/amirhadzi/rt950-community/issues/new/choose) before installing. |

The website has the same routes: [Start here](https://amirhadzi.github.io/rt950-web/#start),
[First install](https://amirhadzi.github.io/rt950-web/#first-install),
[Update](https://amirhadzi.github.io/rt950-web/#update) and
[Recovery](https://amirhadzi.github.io/rt950-web/#recovery).

These are experimental community tools for the **Radtel RT-950 Pro**. USB and
Bluetooth control have been reported working, but a complete physical browser
flash still needs validation. Bluetooth can control a compatible radio; firmware
updates require its USB programming cable.

## Choose a firmware image

Read the [release notes](https://github.com/amirhadzi/rt950-community/releases)
before downloading. Select by the features you need, not just the filename.

- **v0.3.0-experimental: D-STAR + C4FM station data.** Normal analogue transmit
  support, digital callsigns/text/supported position reports, and an experimental
  144 MHz processor clock. This is the processor speed, not an RF band or tuning
  frequency. It does not decode digital speech. Live D-STAR reception on the
  handset remains unverified. See the [community test guide](https://github.com/amirhadzi/rt950-community/blob/main/docs/dstar-community-testing.md).
- **[v0.2.0-experimental](https://github.com/amirhadzi/rt950-community/releases/tag/v0.2.0-experimental): C4FM station data.**
  This earlier profile receives C4FM data without the new D-STAR decoder.
- **v0.1.0 experimental profiles:** `tx-bench` includes analogue transmission
  and diagnostics; `rx-game` is receive-only with an original test-room game.
  They remain available for their documented uses.

All listed releases are experimental. Public images have neutral artwork and
no personal callsign or repeater directory. To retain compiled personal artwork,
palette or game assets, use your own compatible `.ffw` built with those assets.
Saved settings and a recovery backup do not add those assets to a neutral image.

## First installation from stock

Open [First install](https://amirhadzi.github.io/rt950-web/#first-install) in
desktop Chrome. The browser handles the original backup and community install
without the desktop Console. **This new sequence has passed simulated protocol
and failure tests, but has not yet been tested on a physical stock radio.**

1. Confirm that the handset is a Radtel RT-950 Pro. Charge its battery above 50%,
   keep the computer awake and close other programs using the programming cable.
   Disconnect normal radio control in this website before starting.
2. Obtain the matching original stock `.BTF` from [Radtel](https://www.radtels.com/pages/software-download)
   or your dealer. Choose **RT-950 PRO → Firmware**, not the base RT-950 or CPS
   channel software. Extract a ZIP download first, then select its BTF in step 1
   and keep the file. The browser checks
   its structure, but you must establish that its model and version match your
   handset. The backup cannot recreate this original program. If the BTF contains
   the supported stock SSB patch, the browser transfers it locally and verifies
   it to retain USB/LSB/CW reception. No patch bytes are uploaded or redistributed.
   If it is missing or unknown, choose another matching stock file, use Console's
   documented workflow, or explicitly accept continuing without those modes.
3. Choose **Load latest D-STAR/C4FM release**, or select a complete community
   `.ffw` file. Read its release notes and limitations. Neither file selection
   writes anything to the radio.
4. Connect the cable and read the two confirmations. **Install backup reader**
   writes a small verified program to the radio's MCU application flash before
   the backup can be read. It replaces the running stock program, while leaving
   original SPI data, calibration, marker and menu icons intact. It is not a RAM
   download. If you stop here, the reader remains installed; returning to stock
   needs the matching stock BTF. [Reader provenance](reader-provenance.md).
5. Choose **Read original backup**. Allow several minutes for the full flash
   read and independent CRC check. Choose **Save original backup (.fbin)**,
   save the file, then reopen that saved file in the next field. The browser
   compares it byte for byte with this capture before enabling installation.
   Downloading or ticking a box alone cannot pass that check.
6. Keep a second copy of the `.fbin` and the matching stock `.BTF`. The `.fbin`
   contains original SPI storage, marker, menu icons and radio identity. It is
   compatible with Console's backup format. Keep it private and label it for
   this handset. A channel export or another handset's backup will not do.
7. Accept the unsigned-package notice if applicable and the storage-reset
   acknowledgement. Choose **Check this radio and backup**. It rechecks the
   handset, capacity, marker, icons and complete SPI CRC. Installation needs a
   4 or 8 MiB storage chip. A 2 MiB backup can be saved, but installation is refused.
8. Choose **Install community firmware**. Keep the same radio and cable
   connected until final completion. The installer rechecks before writing,
   waits for first-boot storage initialization, compares the recorded calibration
   CRC, writes and verifies all package assets, then verifies the restarted build.
   It imports and verifies the supported SSB patch from your selected stock BTF
   when available.
9. Finish the first-run setup on the handset. Reconnect under **Radio control**
   and check reception and the display. Enter your desired settings and channels.
   Stock channels and recordings are in the recovery backup, but are not imported
   automatically into the new community storage.

If a read is interrupted, use **Reconnect to installed reader** and repeat the
capture while the original SPI data remains intact. A page reload loses the
in-memory capture proof, so a fresh full capture and saved-file check are needed.
If community writing started and failed, use [Recovery](#recovery); do not try
to make an original backup from the partially installed community image.
If the final SSB import fails, keep the stock BTF and the reported error. The
community application may already run, but USB/LSB/CW support is unconfirmed;
ask for patch-import help instead of restarting the stock-backup procedure.

The [Ferrite Console app](https://github.com/FerriteFW/console/releases) remains
an alternative for its documented installation and **Back to stock** workflows.
A full return to stock uses this handset's original backup and matching stock
firmware. A BTF alone cannot restore data after community storage was initialized.
The Ferrite project does not provide support for this community derivative.

## Update over USB

Use this route only when compatible firmware is already running. The updater
checks for the required data layout, called **layout 3**; you do not need to
change that number yourself.

1. Have the original whole-radio backup from this handset ready, plus its
   matching stock firmware for recovery. Keep current settings/channel exports
   and any personal build profile separately.
2. Open [Update](https://amirhadzi.github.io/rt950-web/#update) in desktop Chrome,
   then select **Open the firmware updater**. Connect with the USB programming
   cable. Close Console and other serial tools. Stop surveys, receive audio and
   repeating, and release PTT.
3. Choose the intended release or open its complete `.ffw` file. Read its notes
   and check the filename and SHA-256. Choosing a file does not install it.
4. Select your backup and any requested original marker/icon files. Complete the
   acknowledgements only when they are true, then choose **Check compatibility**.
   This step reads and checks; it does not write firmware. Stop and resolve any
   refusal instead of trying a different handset's backup.
5. Follow the [full web flasher guide](web-flasher.md) to install. Once writing
   begins, keep the tab open, the computer awake and power connected. Wait for
   the final completion message, not just 100% on the MCU stage.
6. Reconnect, compare the build ID with the release, and check normal reception,
   channels, settings and the physical screen. Keep the package and outcome with
   your private recovery records.

If you have no reliable original backup, stop here and [ask for help](https://github.com/amirhadzi/rt950-community/issues/new/choose).
The browser cannot recreate the original stock backup from an already modified
radio. Files selected in the client stay in your browser; they are not uploaded.

## Recovery

- **Before writing starts:** cancel if you selected the wrong file or a check
  fails. Fix that specific problem before trying again.
- **While writing is active:** do not reload, disconnect or power-cycle the radio.
  A stage reaching 100% is not the final result. Only use a power-cycle instruction
  when the updater explicitly says it is waiting for the bootloader, before writing.
- **After a reported failure:** keep the exact error, failed stage, package and
  original backup. If compatible firmware reconnects, recheck and retry the
  complete package. Do not treat a completed MCU transfer as a completed update.
- **If the application no longer connects:** the web updater cannot start.
  Follow the [native cable recovery guide](https://github.com/amirhadzi/rt950-community/blob/main/docs/install-recovery.md#if-the-installation-does-not-complete).
  Use the source archive and instructions from your chosen release. This route
  needs a working programming cable and stock bootloader. If you are unsure about
  the commands, stop and ask for help before writing.
- **To return fully to stock:** use Console's **Back to stock** workflow with this
  handset's original backup and matching stock firmware. Writing only a stock
  MCU image does not restore the whole radio.

A successful package check or simulated update does not prove that a particular
handset can be recovered. Never use another radio's backup or edit recovery files
to bypass a refusal.

## Get help or report a problem

- [Website, cable/Bluetooth connection or browser-update problem](https://github.com/amirhadzi/rt950-web/issues/new/choose)
- [Community firmware, handset behaviour or installation question](https://github.com/amirhadzi/rt950-community/issues/new/choose)
- [D-STAR reception test results](https://github.com/amirhadzi/rt950-community/issues/16)

Say what you tried, what happened, and the exact error. Include your computer's
OS/browser, USB or Bluetooth, firmware build ID, chosen release and failed stage
when available. If you cannot find one of these details, say so; do not guess.

Keep backups, LINK PINs, radio identifiers, received traffic, exact positions,
personal profiles and identifying recordings private. Redact screenshots before
sharing. You do not need to attach a backup to ask for help.
