import { execFile } from "node:child_process";
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { jakartaNow } from "./attendance.js";
import { ConfigError } from "./session.js";
import { clampInt, ValidationError } from "./validate.js";

const run = promisify(execFile);
export const PHOTO_EXT = new Set([".jpg", ".jpeg", ".png", ".heic", ".heif", ".pdf"]);

/** Parses mdls output like `kMDItemContentCreationDate = 2026-11-01 08:12:33 +0000`. Pure, unit tested. */
export function parseMdlsDate(out: string): Date | undefined {
  const m = /=\s*(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{4})/.exec(out);
  if (!m) return undefined;
  const d = new Date(`${m[1]}T${m[2]}${m[3].slice(0, 3)}:${m[3].slice(3)}`);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/**
 * Pure-JS JPEG EXIF DateTimeOriginal / DateTime parser (works on Windows/Linux without external binaries).
 * Reads EXIF timestamps like "2026:11:29 14:30:15" as Asia/Jakarta (+07:00) local camera time.
 */
export function parseJpegExifDate(buf: Uint8Array): Date | undefined {
  if (buf.length < 16 || buf[0] !== 0xff || buf[1] !== 0xd8) return undefined;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = 2;
  while (pos + 4 <= buf.length) {
    if (buf[pos] !== 0xff) break;
    const marker = buf[pos + 1];
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd8)) {
      pos += 2;
      continue;
    }
    const segLen = dv.getUint16(pos + 2, false);
    if (segLen < 2 || pos + 2 + segLen > buf.length) break;
    if (marker === 0xe1 && segLen >= 16) {
      const start = pos + 4;
      // "Exif\0\0"
      if (
        buf[start] === 0x45 &&
        buf[start + 1] === 0x78 &&
        buf[start + 2] === 0x69 &&
        buf[start + 3] === 0x66 &&
        buf[start + 4] === 0x00 &&
        buf[start + 5] === 0x00
      ) {
        const tiff = start + 6;
        const end = pos + 2 + segLen;
        if (tiff + 8 > end) return undefined;
        const le = buf[tiff] === 0x49 && buf[tiff + 1] === 0x49; // "II" vs "MM"
        if (!le && !(buf[tiff] === 0x4d && buf[tiff + 1] === 0x4d)) return undefined;
        if (dv.getUint16(tiff + 2, le) !== 42) return undefined;
        const readStr = (ifdOff: number, tagWanted: number): { str?: string; subIfd?: number } => {
          const base = tiff + ifdOff;
          if (base + 2 > end) return {};
          const count = dv.getUint16(base, le);
          let subIfd: number | undefined;
          for (let i = 0; i < count; i++) {
            const e = base + 2 + i * 12;
            if (e + 12 > end) break;
            const tag = dv.getUint16(e, le);
            const cnt = dv.getUint32(e + 4, le);
            const valOrOff = dv.getUint32(e + 8, le);
            if (tag === 0x8769) subIfd = valOrOff;
            if (tag === tagWanted && cnt >= 19) {
              const sOff = tiff + valOrOff;
              if (sOff + 19 <= end) {
                let s = "";
                for (let k = 0; k < 19; k++) s += String.fromCharCode(buf[sOff + k]);
                return { str: s, subIfd };
              }
            }
          }
          return { subIfd };
        };
        const ifd0Off = dv.getUint32(tiff + 4, le);
        const r0 = readStr(ifd0Off, 0x0132); // DateTime in IFD0
        let raw = r0.str;
        if (r0.subIfd !== undefined) {
          const orig = readStr(r0.subIfd, 0x9003).str ?? readStr(r0.subIfd, 0x9004).str;
          if (orig) raw = orig;
        }
        if (raw) {
          const m = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(raw);
          if (m) {
            const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+07:00`);
            if (!Number.isNaN(d.getTime())) return d;
          }
        }
      }
    }
    pos += 2 + segLen;
  }
  return undefined;
}

async function takenAt(file: string, fallback: Date): Promise<{ at: Date; source: string }> {
  if (process.platform === "darwin") {
    try {
      const { stdout } = await run("mdls", ["-name", "kMDItemContentCreationDate", file], { timeout: 5000 });
      const d = parseMdlsDate(stdout);
      if (d) return { at: d, source: "photo metadata" };
    } catch {
      /* fall back */
    }
  } else {
    const ext = path.extname(file).toLowerCase();
    if (ext === ".jpg" || ext === ".jpeg") {
      try {
        const fh = await open(file, "r");
        try {
          const buf = new Uint8Array(65536);
          const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
          const d = parseJpegExifDate(buf.subarray(0, bytesRead));
          if (d) return { at: d, source: "EXIF metadata" };
        } finally {
          await fh.close();
        }
      } catch {
        /* fall back */
      }
    }
  }
  return { at: fallback, source: "file date" };
}

export async function listInboxPhotos(opts: { date?: string; limit?: number; dir?: string } = {}) {
  const dir = opts.dir ?? process.env.TMS_PHOTO_DIR?.trim();
  if (!dir) throw new ConfigError("TMS_PHOTO_DIR is not set. Put the folder your class photos go into in .env as TMS_PHOTO_DIR, then restart.");
  if (opts.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(opts.date)) throw new ValidationError("date must be YYYY-MM-DD");
  const limit = clampInt("limit", opts.limit, 1, 200, 30);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    throw new ConfigError(`Cannot read the photo folder (${dir}). Check TMS_PHOTO_DIR.`);
  }
  const rows = [];
  for (const n of names) {
    if (n.startsWith(".")) continue;
    const ext = path.extname(n).toLowerCase();
    if (!PHOTO_EXT.has(ext)) continue;
    const full = path.join(dir, n);
    const st = await stat(full).catch(() => undefined);
    if (!st?.isFile() || st.size === 0) continue;
    const t = await takenAt(full, st.birthtimeMs > 0 ? st.birthtime : st.mtime);
    const local = jakartaNow(t.at);
    if (opts.date && local.date !== opts.date) continue;
    rows.push({ path: full, name: n, date: local.date, time: local.time, time_source: t.source, size_mb: Math.round((st.size / 1048576) * 10) / 10, _t: t.at.getTime() });
  }
  rows.sort((a, b) => b._t - a._t);
  return { folder: dir, count: rows.length, photos: rows.slice(0, limit).map(({ _t, ...r }) => r) };
}
