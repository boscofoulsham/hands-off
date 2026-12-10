// Minimal deterministic ZIP writer. Uses only node:zlib and node:buffer.
// Supports files only (no directory entries), deflate or stored, UTF-8 names, a fixed DOS
// timestamp and the entry order the caller gives. No ZIP64: it throws on anything that needs it.
import { Buffer } from "node:buffer";
import { deflateRawSync } from "node:zlib";

export interface ZipEntry {
  /** Path inside the archive, forward slashes, no leading slash, no "." or ".." segments. */
  name: string;
  data: Uint8Array;
  /** Unix permission bits stored in the external attributes. Defaults to 0o644. */
  mode?: number;
}

/** 2026-01-01 00:00:00 as a DOS date and time. Fixed so that builds are reproducible. */
export const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
export const DOS_TIME = 0;

const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC-32 (IEEE 802.3, as used by ZIP). */
export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function checkName(name: string): void {
  if (name === "" || name.startsWith("/") || name.includes("\\") || name.includes("\0")) {
    throw new Error(`invalid zip entry name: ${JSON.stringify(name)}`);
  }
  if (name.split("/").some((s) => s === "" || s === "." || s === "..")) {
    throw new Error(`invalid zip entry name: ${JSON.stringify(name)}`);
  }
}

/** Build a ZIP archive from entries, in the order given. */
export function createZip(entries: ZipEntry[]): Buffer {
  if (entries.length > 0xffff) throw new Error("too many entries for a non-ZIP64 archive");
  const seen = new Set<string>();
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    checkName(e.name);
    if (seen.has(e.name)) throw new Error(`duplicate zip entry: ${e.name}`);
    seen.add(e.name);
    const name = Buffer.from(e.name, "utf8");
    const raw = Buffer.from(e.data.buffer, e.data.byteOffset, e.data.byteLength);
    const deflated = raw.length > 0 ? deflateRawSync(raw, { level: 9 }) : raw;
    const useDeflate = raw.length > 0 && deflated.length < raw.length;
    const body = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    if (raw.length > 0xfffffffe || offset > 0xfffffffe) throw new Error("archive too large for a non-ZIP64 archive");
    const crc = crc32(raw);
    const flags = 0x0800; // bit 11: names are UTF-8

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, name, body);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4); // made by: Unix, spec 2.0
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(DOS_TIME, 12);
    cd.writeUInt16LE(DOS_DATE, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt16LE(0, 30); // extra
    cd.writeUInt16LE(0, 32); // comment
    cd.writeUInt16LE(0, 34); // disk number
    cd.writeUInt16LE(0, 36); // internal attrs
    const mode = (0o100000 | ((e.mode ?? 0o644) & 0o7777)) >>> 0;
    cd.writeUInt32LE(((mode << 16) >>> 0), 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);

    offset += local.length + name.length + body.length;
  }

  const cdBuf = Buffer.concat(central);
  if (offset + cdBuf.length > 0xfffffffe) throw new Error("archive too large for a non-ZIP64 archive");
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, cdBuf, end]);
}
