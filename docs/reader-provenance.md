# Backup reader provenance

RT950 Web includes the original, unmodified Ferrite backup reader from
[Ferrite v0.9.9](https://github.com/FerriteFW/ferrite/releases/tag/v0.9.9), whose
source is pinned to `6dfee849f9b43fed4978e9ded2ab74854a9b57b1`.
The local filenames include the version; the contents are unchanged.

| Local asset | Official release asset | Bytes | SHA-256 |
| --- | --- | --- | --- |
| `web/reader/ferrite-reader-0.9.9.btf` | [ferrite-reader.btf](https://github.com/FerriteFW/ferrite/releases/download/v0.9.9/ferrite-reader.btf) | 38,912 | `3374ffb873b7d2cf22ec1c77f3a7bb0ab444b0267120120a5245ad83ec41114b` |
| `web/reader/ferrite-reader-0.9.9.btf.minisig` | [ferrite-reader.btf.minisig](https://github.com/FerriteFW/ferrite/releases/download/v0.9.9/ferrite-reader.btf.minisig) | 284 | `9cf5216635613ed4fd91c88d193ab903557420ee6c9c80f0f801c93b0ea3a8b0` |

The source and memory map are in the pinned upstream
[reader directory](https://github.com/FerriteFW/ferrite/tree/6dfee849f9b43fed4978e9ded2ab74854a9b57b1/reader).
The read commands are implemented in
[reader.rs](https://github.com/FerriteFW/ferrite/blob/6dfee849f9b43fed4978e9ded2ab74854a9b57b1/crates/ferrite-core/src/reader.rs).

## What the reader changes

Installing this reader replaces part of the stock MCU application in persistent
flash, starting at `0x08003000`, before the complete SPI backup can be read.
It is not a RAM-only program. Its memory map keeps it below `0x08040000`,
preserving the stock menu icons at `0x08080000` and marker at `0x080F0000`.
The reader reads the SPI data without replacing it.

The original backup contains the whole SPI image, radio identity, marker and
menu icons. It does not contain the original full MCU application or extract its
SSB patch. The browser can separately import the supported SSB patch from the
owner's selected stock BTF using the firmware's bounded SSB command, then checks
the stored patch hash. These private patch bytes are never shipped with this site.
A matching
stock `.BTF` from Radtel or the dealer is a separate recovery input. A browser
must explain the reader write before the user authorises it, then require the
complete saved backup to be reopened and verified before the community install.
No new physical first-install or recovery result is claimed by this provenance
record or by the site's synthetic tests.

## Packaging checks

The site builder admits exactly the two reader files listed above. It checks
both sizes and SHA-256 values, then verifies the detached minisign signature
using the pinned Ferrite release key already used by the firmware parser:

```text
RWQbhRdY9EcsW+Has6GdiIJMPCVPZltho1Lv4lkOpBYls0fxgxZ6Tvai
```

The verified bytes are the same snapshot used for the static version and output.
A build containing `js/stock-reader.mjs` requires both assets. Source fixtures
without the reader module or reader directory can still build without them.
The directory is not copied recursively: backups, stock firmware, unrelated
binaries and metadata placed beside the reader are excluded. Symlinks and hard
links are refused. The source-only `.gitattributes` preserves signed bytes
across Git checkouts and is not published as a reader asset.

Runtime code must independently verify the pinned reader hash before sending it
to a radio. The reader's upstream signature does not sign the separate unsigned
RT950 Community firmware package.

## Licence and attribution

The reader remains licensed under the upstream PolyForm Noncommercial License
1.0.0. The existing [licence](../notices/LICENSE.md),
[third-party notices](../notices/THIRD-PARTY-LICENSES.md) and
[trademark terms](../notices/TRADEMARKS.md) remain with the site and source.
RT950 Web is an unofficial community derivative; these assets are not relicensed
or presented as a new official Ferrite release.

Required Notice: Copyright 2026 Alex Harvey (https://ferritefw.dev)
