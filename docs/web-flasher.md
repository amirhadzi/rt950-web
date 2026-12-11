# Update your radio with the web flasher

For first installation or recovery, begin at [Start here](start-here.md).
This guide uses [RT950 Web](https://amirhadzi.github.io/rt950-web/#update) to update a
**Radtel RT-950 Pro that already runs compatible community firmware**. Updates
use the USB programming cable. Bluetooth and the synthetic demo cannot flash firmware.

As of 3 December 2026, an operator has reported successful USB and Bluetooth
control. The browser update process has automated tests, but a complete physical
browser flash has **not yet been verified**. Treat this updater and its community
firmware as experimental.

## Is this the right installation method?

| Your radio | What to do |
| --- | --- |
| Already running compatible firmware with data layout 3 | Follow this guide. **Check compatibility** confirms the installed layout before writing. |
| Still running stock firmware, or needs its first migration | Follow [First installation from stock](start-here.md#first-installation-from-stock), using Ferrite Console. This web client does not perform initial installation or create the original backup. |
| Has no reliable backup from this handset | Establish the backup and recovery path first. A backup from another radio is not a substitute. |
| An earlier update failed and the application no longer connects | Use the native cable recovery procedure described below. The web updater must connect to compatible running firmware before it can start. |

The website itself can be updated without flashing your radio. Reloading the
client does not replace your firmware, boot logo or selected theme.

## Have these ready

- A desktop computer running Chrome and the radio's USB programming cable.
  The browser connects through its serial-port chooser; see [Chrome's Web Serial
  documentation](https://developer.chrome.com/docs/capabilities/serial).
- A charged battery or reliable power for the radio. Keep the computer awake
  throughout the update.
- The complete `.ffw` package you intend to install, or a published release
  offered by the client. Keep a local copy of the package and its SHA-256.
- The original whole-radio backup from **this handset**, plus its matching stock
  firmware for recovery. Accepted backup inputs are a Ferrite `.fbin` archive or
  a raw whole-SPI `.bin` of 2, 4 or 8 MiB. A settings export or calibration-only
  file is insufficient.
- The original `marker.bin` and `icons.bin` if they are not included in the
  backup. The client requires these recovery files when the selected image
  overwrites their original locations. Use the files saved from this handset;
  do not invent or borrow replacements.

Save any current settings or channel exports separately before updating. A stock
backup is a recovery copy; it is not necessarily a record of your latest personal
configuration. Keep your personal build profile and assets as well.

Close Ferrite Console, serial terminals, loggers and any other browser tab using
the cable. Stop receive audio, channel surveys and crossband repeating, and
release PTT before starting. Only one application should own the port.

## 1. Connect over the cable

1. Power on the radio and attach its programming cable to the computer.
2. Open [Update](https://amirhadzi.github.io/rt950-web/#update) in Chrome and
   choose **Open the firmware updater**. Use the HTTPS address above; opening
   a downloaded HTML file directly is not the supported connection method.
3. On compatible firmware, set the cable port to **Auto** or **Link** under
   **MENU → 0 → 9 → 2 → 3**. If a radio PIN is enabled, open **Connection help**
   on the website and enter it in **Radio PIN, if enabled**. The client accepts
   a four- to six-digit PIN.
4. Click **Connect cable** and select the programming cable in Chrome's chooser.
   On Windows, this is the cable's COM port. The chooser's displayed name varies
   with the cable and operating system. Do not select a Bluetooth serial port.
5. Wait for **Radio connected**. Check that **Radio control** shows the expected
   radio state, then open **Firmware**.

The client sets the cable rate automatically. You do not need to choose a baud
rate or enter a COM number into the page.

## 2. Choose the intended firmware

Under **01 Choose firmware**, use one of these options:

- For a hosted image, read its **Release notes**, check the profile and release
  tag, then click **Use this release**. The client downloads and checks the
  package. This does not install it.
- For your own compatible build, select its complete `.ffw` under **Or open a
  local community package**. The file is read locally and is not uploaded.

The **v0.3.0-experimental D-STAR + C4FM station-data** image
(`tx-digital-data-dstar-144`) retains normal analogue transmission, receives
digital station data and uses an experimental 144 MHz processor clock. It has no digital
speech codec; live D-STAR reception still needs handset validation.

The earlier **v0.2 C4FM-only station-data** image remains available, along with
**v0.1 TX + bench diagnostics** (`tx-bench`) and **Receive-only + test room**
(`rx-game`). These profiles do not include the new D-STAR decoder. See [Choose a firmware image](start-here.md#choose-a-firmware-image)
and each release's notes. All listed releases are experimental.

Public images use neutral artwork and defaults. **To retain custom compiled boot
art, palette or game assets, choose your personal `.ffw` built with those assets.**
A recovery backup does not add personal artwork to a neutral package. Saved
settings may survive an update, but that does not guarantee the intended
appearance or configuration; check them afterwards.

Wait for the package summary. Check the filename, size, SHA-256 and listed parts.
For a hosted release the client compares its size and hash with the catalog.
For a local package, compare the displayed SHA-256 with your trusted release or
build record. Package checks establish file integrity; an unsigned package is
not authenticated as coming from a particular publisher.

## 3. Select this radio's recovery backup

1. Under **02 Verify your recovery backup**, choose the original `.fbin` or
   whole-SPI `.bin` using **Whole-radio backup from this handset**.
2. If needed, open **Companion files for a raw SPI backup** and select the saved
   **Original marker.bin** and **Original icons.bin**. A complete `.fbin` can
   supply these itself. If a companion conflicts with the archive, the client
   refuses it.
3. Read the backup summary and warnings. A backup containing a radio ID must
   match the connected handset. A raw backup normally lacks that ID, so the
   client cannot independently establish its ownership: keep the association
   yourself.
4. Tick **This is the original backup for the radio I am updating.** only when
   that is true. For an unsigned community package, also tick **I intend to
   install this unsigned community firmware.**

The client rejects malformed backups, blank calibration and a pending stock
update. Resolve the reported problem using the original backup/stock workflow;
do not modify the backup just to bypass a refusal. Selecting a backup here
validates recovery inputs; it does not restore the whole backup to the radio.

## 4. Check compatibility, then install

1. Click **Check compatibility** under **03 Check and install**. This reads the
   radio and checks the selected files, identity, layout and activity. **It does
   not write firmware.** Resolve any warning or refusal before continuing.
2. When the result says it is ready, confirm that the same handset and intended
   package are still selected. Do not swap radios after the check. Changing
   inputs or reconnecting requires a new compatibility check.
3. Click **Install verified package** when you are ready to write the radio.
   Keep this page open, the cable connected and power stable. Do not reload,
   close the tab, let the computer sleep, or use the radio during the transfer.

The update runs through several stages. Its percentage describes the current
stage, so **100% during MCU writing is not the end of the complete update**.
Packages without additional assets skip the asset-writing and finalization stages.

| Stage shown | What is happening |
| --- | --- |
| `preflight` | The client repeats the identity, layout and idle checks. |
| `bootloader` | The radio is entering its update loader. Only while the message explicitly says it is waiting for the bootloader, and before writing starts, may the instructed power cycle be used if needed. |
| `mcu` | The main firmware is being written. Keep power and the cable connected. |
| `starting` | The new firmware is starting and its build is being checked. There is still more work to do. |
| `spi` | The package's additional data/assets are being written and checked. |
| `stamp` | The installation is being finalized; the radio restarts and the client checks it again. |
| `complete` | The required package stages and final checks have succeeded. |

**Cancel before writing** is available only before firmware writing begins.
Once it becomes disabled, let the update finish. Do not power-cycle during MCU,
asset writing or finalization, even if the screen looks unfamiliar or a progress
stage pauses briefly.

Wait for **Update completed: MCU and SPI parts verified. Reconnect to inspect the
running build and your settings.** The client then disconnects deliberately.
Any error instead of this result means the complete update has not been verified.

## 5. Reconnect and check the result

Click **Connect cable** again and select the same port. Check the running build
in **Connection details** and on the handset's About screen against the intended
release or build record. Check the physical boot screen, selected theme, channels,
settings and normal reception. The browser's approximate screen drawing cannot
verify boot artwork or game pixels.

Keep the package, its hash, your original backup and the outcome together in your
private records. If the logo or theme is wrong, first check which `.ffw` you
installed and whether the intended theme is selected. Reinstall a verified
personal build if necessary; a neutral release does not contain your private art.

## If something goes wrong

| Symptom | Next step |
| --- | --- |
| **Connect cable** is unavailable | Use desktop Chrome at the HTTPS site. Check the page's browser-support message. |
| The cable is absent from the chooser | Before any update begins, check the USB connection and whether the operating system sees the cable. On Windows, identify its COM port in Device Manager. Use the cable manufacturer's driver instructions if a driver is missing. |
| The port cannot be opened | Close other programs and browser tabs holding it, then reconnect. |
| Authorization or PIN is refused | Check **Connection help**, enter the radio's actual PIN if enabled, and reconnect. |
| **Check compatibility** stays disabled | Connect by cable, stop audio, select valid firmware and backup files, and complete the applicable acknowledgements. Demo and Bluetooth connections cannot pass this step. |
| Layout, radio ID, backup or missing marker/icon check fails | Resolve that exact mismatch. Do not switch to another radio's backup or bypass the check. Initial stock installation belongs in Console. |
| Bootloader does not answer before writing | Read the displayed waiting instruction. If the attempt ends, reconnect and retry only after resolving the cable/bootloader problem. |
| An error occurs after writing has begun, or the MCU finishes but the assets do not | Keep the package, backup and exact error. Treat it as an incomplete update. If compatible firmware reconnects, recheck and retry the complete package. Otherwise use the native recovery procedure below. |

For a quick decision about the next step, read [Recovery](start-here.md#recovery).
For native cable recovery, open your [chosen firmware release](https://github.com/amirhadzi/rt950-community/releases),
download its source ZIP and extract it. Read that archive's
**`docs/install-recovery.md`** for the native updater, backup-aware dry run and
recovery commands. The [online recovery guide](https://github.com/amirhadzi/rt950-community/blob/main/docs/install-recovery.md)
is also available; use the archived guide matching your package when following
commands. A complete return to stock uses the original backup and matching stock
firmware through the upstream Console workflow; writing a
stock MCU image alone is not a whole-radio restoration.

Report [website or browser-update problems](https://github.com/amirhadzi/rt950-web/issues/new/choose)
or [community firmware and installation questions](https://github.com/amirhadzi/rt950-community/issues/new/choose)
in the appropriate issue tracker. Include the client/release version, firmware
profile, failed stage and error text when available, after removing personal details.
Say if a requested detail is unknown. **Do not attach radio backups, private
profiles, received messages or recordings.** Local files
selected in this client are not uploaded; ordinary website and firmware-download
requests still go to the hosting service.

For connection, survey, media and hosting details, see the
[client guide](web-client.md).
