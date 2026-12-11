# Start here: your Radtel RT-950 Pro

Choose the route that matches your radio. You do not need to build firmware to
use a published download.

| Your situation | Start here |
| --- | --- |
| You want to look around first | [Explore RT950 Web](https://amirhadzi.github.io/rt950-web/#start), then choose **Try the demo**. It does not connect to a radio. |
| The radio still has its original stock firmware | [First installation](#first-installation-from-stock), using the native Ferrite Console app. |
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

The browser does not create the original backup or perform the first migration
from stock. Use the native **Ferrite Console** app for that step. The following
sequence follows the [pinned upstream instructions](https://github.com/FerriteFW/ferrite/blob/6dfee849f9b43fed4978e9ded2ab74854a9b57b1/README.md#start-here-use-ferrite-on-your-radio)
and [Console's installation screens](https://github.com/FerriteFW/console/blob/v0.9.12/src/lib/components/InstallWizard.svelte).
Follow the prompts shown by your installed Console version.

1. Confirm that the handset is a Radtel RT-950 Pro. Charge its battery above 50%
   and keep power reliable. Close other programs using its programming cable.
2. Download Ferrite Console from its [official releases](https://github.com/FerriteFW/console/releases).
   Choose the Windows portable `.exe`, macOS `.dmg` or Linux `.AppImage` for your
   computer. Open the app and connect the radio with its programming cable.
3. Open **Install** in Console and follow **Connect → Back up → Install → Done**.
   Use **Save the backup…**, save the whole-radio backup, then confirm **I have
   saved it** only after saving. Keep a second copy and identify privately which
   handset it belongs to. A settings or channel export is not this backup.
4. Keep the recovery files from this handset. Obtain the matching stock firmware
   separately from [Radtel's downloads](https://www.radtels.com/pages/software-download)
   or your dealer. On Radtel's page, find **RT-950 PRO → Firmware**, not the
   RT-950 section or CPS programming software. Console does not create this
   stock `.BTF` file. If marker and icon files were saved separately, keep them
   too. If the backup or matching stock firmware is missing or uncertain, stop
   and ask for help before replacing firmware.
5. Choose **Install Ferrite** when ready and follow Console's instructions. Keep
   power and the cable connected during writing. Finish the radio's first-run
   setup and check that it starts normally before closing Console. This installs
   upstream Ferrite; the community package is a separate update.
6. To install a community image afterwards, use [Update over USB](#update-over-usb).
   Proceed only if the web compatibility check accepts the installed firmware
   and data layout. If it refuses, stop and ask for help.

Console's **Back to stock** workflow uses the original backup and matching stock
firmware. Keep both. These are upstream-documented steps, not a new physical
first-install or recovery test. For a Console-specific problem, use
[Console's issue tracker](https://github.com/FerriteFW/console/issues).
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
