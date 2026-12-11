# Using RT950 Community and the web client

New to this project? [Start here](start-here.md) to choose first installation,
updating or recovery. To look around, open the [web client](https://amirhadzi.github.io/rt950-web/#start)
and choose **Try the demo**. It does not connect to or change a radio. The
demo's messages, pictures and tone are synthetic.

This project targets the **Radtel RT-950 Pro** with compatible community firmware.
The public downloads are experimental. USB and Bluetooth control have been
reported working by the operator; browser flashing and the newly added media
features still need physical handset validation.

## Choose the right starting point

| Your radio | Next step |
| --- | --- |
| Still running stock firmware | Use [First installation](start-here.md#first-installation-from-stock). The browser can install a reader, create and verify your original backup, then install community firmware. Physical first-install testing is pending. |
| Already running compatible community firmware | Connect below. For firmware changes, follow [Update over USB](start-here.md#update-over-usb). |
| Running a personal image with custom artwork or game assets | Keep the personal profile and matching image. A neutral download can replace compiled customisations. Read the personal-image section of the [flashing guide](web-flasher.md) before updating. |
| An update failed or the radio no longer connects | Start with [Recovery](start-here.md#recovery). Keep the error and this handset's original backup. |
| No radio connected | Use the demo. Installation is disabled in demo mode. |

The [v0.3.0-experimental release](https://github.com/amirhadzi/rt950-community/releases/tag/v0.3.0-experimental)
adds D-STAR and C4FM station data, normal analogue transmission and an experimental
144 MHz processor clock. It provides no digital speech, and live D-STAR reception remains
unverified. The earlier v0.2 C4FM-only profile and v0.1 `tx-bench` and `rx-game`
profiles remain available for their documented uses. See [Choose a firmware image](start-here.md#choose-a-firmware-image)
for the differences. All listed releases are experimental; read their release notes.

## Connect over USB

1. Open the client in desktop Chrome using its HTTPS address. Connect the radio's
   programming cable and power the radio normally.
2. Close other programs or browser tabs using that cable, including Console,
   serial terminals and local capture tools.
3. On compatible firmware, set the cable port to **Auto** or **Link** under
   **MENU → 0 → 9 → 2 → 3**. If the radio has a LINK PIN, expand **Connection help**
   and enter it before connecting. Use the PIN configured on that radio.
4. Select **Connect cable**, choose the cable's serial port in Chrome's chooser,
   and grant access. On Windows this may appear as a USB serial device or COM port.
5. Check that the client says **Radio connected**. Use **Refresh readback** and
   compare the active frequency and screen with the handset.

The client selects the serial settings; there is no manual baud-rate field.
The programming cable uses Web Serial, even when the connector is USB. See
[Chrome's Web Serial guide](https://developer.chrome.com/docs/capabilities/serial)
for browser permission and platform details.

## Connect over Bluetooth

1. Enable the radio's supported Bluetooth link and bring it near the computer.
2. Select **Bluetooth** in the client and choose the intended radio in the
   browser's device chooser. Allow access when prompted.
3. Refresh readback and compare it with the handset before changing anything.

The client needs the radio's BT513 BLE UART service. Ordinary Bluetooth Classic
pairing does not provide it. Support also depends on the browser and operating
system; if the chooser cannot find a compatible service, use USB. Bluetooth
supports controls, readback, logs and stored pictures; it cannot flash firmware
or stream receive audio. Large picture downloads can take minutes. See
[Chrome's Web Bluetooth guide](https://developer.chrome.com/docs/capabilities/bluetooth).

## Tune and open a radio tool

On **Radio control**, choose a slot, enter the frequency in **MHz**, select a
receive mode and press **Apply tuning**. The keypad and tuning-knob buttons act
on the radio. **Long press** changes the keypad gesture. Always use the returned
screen and frequency to confirm what happened.

The **Radio tools** buttons open Signals, Morse, repeater finder, GPS, band scope,
frequency counter, tone search, ACARS, SSTV and the radio's logs. Opening a tool
can change which receiver is active. Some tools require a particular compiled
feature or installed data; an unavailable-tool message is not proof of a broken
connection. The Hacker colour palette is an appearance setting, not a switch
that installs missing firmware features.

Signals offers **Levels**, **Pulses**, **Morse**, **RTTY** and **PSK31** readback.
Use a suitable known signal and receiver configuration when checking a decoder.
The repeater finder needs a directory and position. GPS needs the handset's GPS
receiver to obtain a fix. Scope readback shows summary measurements, not a full
live spectrum display.

**Draw firmware screen** draws the text and shapes available through readback.
It is an approximation using browser fonts and icon boxes. It cannot show the
actual boot logo, Doom pixels or every graph; check those on the physical screen.

## Run a channel survey

1. Stop other scans and dedicated pager/APRS reception. Disable Low Power Mode on
   the handset. Use an active FM, NFM, AM or narrow-AM slot in one VHF/UHF receiver
   band; clear reverse/clarifier settings.
2. Open **Survey**. Enter 1–16 distinct frequencies in MHz, one per line, all in
   the same receiver band as the active slot.
3. Choose a dwell time between 250 and 10,000 ms and a busy threshold. The default
   1,000 ms and −100 dBm are starting values, not calibrated antenna measurements.
4. Press **Start survey**. Watch the observed time, samples and gaps as well as
   the waterfall. The radio visits channels sequentially; it does not listen to
   all of them at once. Short bursts between visits can be missed.
5. Press **Stop** when finished. Confirm **STOPPED** and check that normal
   reception returns. Stop before starting USB audio or changing to another tool.
6. Use **Export JSONL** for the observation history or **Export latest CSV** for
   the current cumulative channel counters. **Clear local capture** clears the
   browser's stored observations.

The browser retains up to 2,000 observation records and reports discarded history.
A blank or missing reading is not a quiet channel. Occupancy requires measured
observation time. Disconnect attempts to stop a survey started by this client;
after a lost connection, check the handset and stop it there if it is still running.

## Read decoded events

Open **Decode log**, select **Read latest**, and use **Load older** for earlier
stored records. Select a source to filter the list. **Follow while this tab is
open** polls for new stored records; it does not create a separate radio decoder.
**Export visible JSON** saves the filtered list and its metadata locally.

Up to 500 records are retained. Ages mean seconds before the associated browser
read, not an independently verified UTC reception time. The client reports
possible polling gaps, resets and evictions. A successful connection or a pager
sync/header counter does not establish that a complete message was decoded.
**Clear local list** clears the browser copy, not the handset log. A new connection
clears the previous device's captured history.

## Download SSTV pictures

Open **SSTV pictures** and select **Read picture slots**. Slot 0 is the outgoing
slot; the other three hold received pictures. Choose **Open picture** for a stored
image, then **Save PNG**. A finalized partial reception can be downloaded; an
image still being received must finish first. **Cancel download** stops the read
without deleting or modifying the stored picture. USB is faster for large images.

## Listen and save audio

Use USB, stop the survey, open **Receive audio**, then select **Start receive
audio**. Audio uses the cable exclusively, so other controls and updates pause.
Select **Stop audio** to restore the normal control link, then confirm readback.
If restoration fails, reconnect rather than continuing with an uncertain link.

**Save WAV** saves the first five minutes of retained audio. Missing wire frames
are represented by silence, quiet timing is approximate, and losses inside the
radio cannot all be counted. Do not use the recording as a precise timing record.
Demo audio is a generated tone, with a clearly named demo download.

## If something does not work

| Symptom | Try this |
| --- | --- |
| Connect button unavailable | Use desktop Chrome at the HTTPS address. Check the client's browser-support message. |
| Cable missing or port busy | Check the cable/OS driver and close every other program holding the port. Select the actual cable in the chooser. |
| PIN/authentication error | Reconnect with the radio's LINK PIN entered under Connection help. |
| Bluetooth device not offered | Check BLE support, radio link settings and distance. Try USB; Classic pairing alone is insufficient. |
| Controls greyed out | Finish or cancel a picture transfer, stop audio, or allow the current operation to finish. Never interrupt an active flash. |
| Audio Start unavailable | Use USB and stop the survey first. The installed firmware must support receive audio. |
| Tool unavailable | Check the installed build/profile and required directory/GPS data. Changing the colour theme cannot add code. |
| Picture read rejected | Wait for reception to finish, read the slots again and retry. A changing slot cannot provide a reliable snapshot. |
| No decoded messages | Check the handset log and receiver/decoder configuration. Empty logs can reflect no decodable traffic or decoder limitations; reconnecting alone does not resolve that distinction. |
| Old interface after an update | Finish active operations, disconnect, then reload the page. |
| Firmware update failed | Use the failure/recovery section of the [flashing guide](web-flasher.md). Do not treat the MCU stage alone as a completed installation. |

Report [website, connection or browser-update problems here](https://github.com/amirhadzi/rt950-web/issues/new/choose).
For handset behaviour or installation questions, use [community firmware support](https://github.com/amirhadzi/rt950-community/issues/new/choose).
Include the client version/commit, firmware build ID, selected profile, browser/OS,
USB or Bluetooth, steps and exact error when available. Say when a detail is unknown.
Use synthetic examples or aggregate counters. Do not post backups, LINK PINs,
received message bodies, radio identifiers, location-bearing logs, personal artwork or field recordings.
The client has no upload service; exporting a file saves it on your computer.

For developers and maintainers, the [client and hosting guide](web-client.md)
describes the protocol, build and publication boundaries.
