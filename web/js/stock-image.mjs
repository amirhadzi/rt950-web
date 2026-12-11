// Read-only stock-file compatibility. Pinned tools/btf.py crypt() leaves the
// final ceil(length / 1024) block plain, even when that block is incomplete.
// Required Notice: Copyright 2026 Alex Harvey (https://ferritefw.dev)
import { bytes } from "./zip.mjs";
import { unpackBtf, APP_BASE, BTF_MAX } from "./firmware.mjs";

export function unpackStockBtf(input) {
  const source = bytes(input);
  if (source.length < 2048 || source.length > BTF_MAX)
    throw new Error("Stock MCU BTF size is outside limits");
  const paddedLength = Math.ceil(source.length / 1024) * 1024;
  if (paddedLength > BTF_MAX)
    throw new Error("Padded stock MCU BTF size is outside limits");
  const padded = new Uint8Array(paddedLength).fill(255);
  padded.set(source);
  const image = unpackBtf(padded);
  const originalLength = source.length - 1024;
  const reset = new DataView(image.buffer, image.byteOffset, image.byteLength).getUint32(4, true);
  if ((reset & ~1) >= APP_BASE + originalLength)
    throw new Error("MCU reset vector is outside the original stock image");
  // Padding exists only to select the right decryption boundary. Match Python's
  // unpack() output, without inventing bytes in the owner's original image.
  return image.slice(0, originalLength);
}
