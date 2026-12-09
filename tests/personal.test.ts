import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseJpegExifDate } from "../src/inbox.js";
import { appendReportToLocalDb, lintTeacherText, readPersonalGuide } from "../src/personal.js";

function buildJpegWithExif(dateStr: string, littleEndian = true): Uint8Array {
  // Build minimal JPEG SOI + APP1(Exif\0\0 + TIFF header + IFD0 pointing to ExifIFD + DateTimeOriginal 0x9003)
  const buf = new Uint8Array(128);
  const dv = new DataView(buf.buffer);
  buf[0] = 0xff;
  buf[1] = 0xd8; // SOI
  buf[2] = 0xff;
  buf[3] = 0xe1; // APP1
  const tiff = 12; // 4 (markers) + 2 (len) + 6 ("Exif\0\0")
  // "Exif\0\0"
  buf.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 6);
  // TIFF byte order
  buf[tiff] = littleEndian ? 0x49 : 0x4d;
  buf[tiff + 1] = littleEndian ? 0x49 : 0x4d;
  dv.setUint16(tiff + 2, 42, littleEndian);
  dv.setUint32(tiff + 4, 8, littleEndian); // IFD0 at offset 8

  // IFD0 at tiff + 8: 1 entry (ExifIFDPointer 0x8769 -> offset 26)
  const ifd0 = tiff + 8;
  dv.setUint16(ifd0, 1, littleEndian);
  dv.setUint16(ifd0 + 2, 0x8769, littleEndian);
  dv.setUint16(ifd0 + 4, 4, littleEndian); // LONG
  dv.setUint32(ifd0 + 6, 1, littleEndian);
  dv.setUint32(ifd0 + 10, 26, littleEndian);
  dv.setUint32(ifd0 + 14, 0, littleEndian);

  // ExifIFD at tiff + 26: 1 entry (DateTimeOriginal 0x9003 -> offset 44)
  const exifIfd = tiff + 26;
  dv.setUint16(exifIfd, 1, littleEndian);
  dv.setUint16(exifIfd + 2, 0x9003, littleEndian);
  dv.setUint16(exifIfd + 4, 2, littleEndian); // ASCII
  dv.setUint32(exifIfd + 6, 20, littleEndian);
  dv.setUint32(exifIfd + 10, 44, littleEndian);
  dv.setUint32(exifIfd + 14, 0, littleEndian);

  // ASCII date at tiff + 44
  for (let i = 0; i < dateStr.length; i++) buf[tiff + 44 + i] = dateStr.charCodeAt(i);
  buf[tiff + 44 + dateStr.length] = 0;

  const segLen = 6 + 44 + 20 + 2; // length includes its own 2-byte field
  dv.setUint16(4, segLen, false);
  return buf;
}

describe("lintTeacherText", () => {
  it("passes Ms Eileen's natural authentic report phrasing", () => {
    const res = lintTeacherText(
      "Amy learned how to operate a computer, including how to use its mouse and keyboard through a series of exercises. She also developed fine motor skills through activities like clicking, dragging, and typing.",
      "report",
      "Computer & Literacy Concept",
    );
    expect(res.clean).toBe(true);
    expect(res.warnings).toEqual([]);
  });

  it("flags em-dashes, AI clichés, and robotic quoted lesson lists", () => {
    const res = lintTeacherText(
      'Isco demonstrated commendable skills — consistently earning strong scores across Lessons 1 through 7 in "Broadcast The Greeting Card", "Flying Game", and "Virus in Item", making him a pleasure to teach.',
      "report",
      "Coding Application",
    );
    expect(res.clean).toBe(false);
    expect(res.warnings.some((w) => w.includes("em-dash"))).toBe(true);
    expect(res.warnings.some((w) => w.includes("consistently earning strong scores"))).toBe(true);
    expect(res.warnings.some((w) => w.includes("pleasure to teach"))).toBe(true);
    expect(res.warnings.some((w) => w.includes("quoted titles"))).toBe(true);
  });

  it("flags formal openings in Daily Journals", () => {
    const res = lintTeacherText("<p>Dear parents, Amy worked on Kodu today.</p>", "journal");
    expect(res.clean).toBe(false);
    expect(res.warnings.some((w) => w.includes("Dear parents"))).toBe(true);
  });
});

describe("readPersonalGuide & appendReportToLocalDb", () => {
  it("falls back cleanly when TMS_GUIDES_DIR is not set", async () => {
    const g = await readPersonalGuide("report", {});
    expect(g.source).toBe("fallback");
    expect(g.content).toContain("Hamburger Method");
  });

  it("loads markdown guides from TMS_GUIDES_DIR and syncs local DB idempotently", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tms-personal-"));
    try {
      await fs.writeFile(path.join(dir, "WRITING_STYLE_GUIDE.md"), "# Custom Eileen Guide\nKeep it warm.", "utf8");
      await fs.writeFile(
        path.join(dir, "students_cms_dump.json"),
        JSON.stringify([
          {
            student_id: 66026,
            specName: "Amy",
            sessions: [{ session_id: 69252, books: [{ session_history_id: 210568, reports: [] }] }],
          },
        ]),
        "utf8",
      );
      await fs.writeFile(path.join(dir, "STUDENTS_DB.md"), "# Students DB\n", "utf8");

      const g = await readPersonalGuide("report", { TMS_GUIDES_DIR: dir });
      expect(g.source).toBe("file");
      expect(g.content).toContain("Custom Eileen Guide");

      const entry = {
        studentId: 66026,
        sessionId: 69252,
        bookId: 210568,
        reportId: 9991,
        reportName: "Lesson 1 - Lesson 8",
        status: "waiting_approval",
        criterias: [{ id: 7, name: "Computer & Literacy Concept", score: 92, note: "Amy did great." }],
      };

      const first = await appendReportToLocalDb(entry, { TMS_GUIDES_DIR: dir });
      expect(first.synced).toBe(true);
      expect(first.files_updated).toEqual(["students_cms_dump.json", "STUDENTS_DB.md"]);

      const dump = JSON.parse(await fs.readFile(path.join(dir, "students_cms_dump.json"), "utf8"));
      expect(dump[0].sessions[0].books[0].reports).toHaveLength(1);
      expect(dump[0].sessions[0].books[0].reports[0].name).toBe("Lesson 1 - Lesson 8");

      // Second call should not duplicate
      const second = await appendReportToLocalDb(entry, { TMS_GUIDES_DIR: dir });
      expect(second.synced).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("parseJpegExifDate (Windows/cross-platform EXIF)", () => {
  it("parses little-endian and big-endian EXIF DateTimeOriginal as Jakarta time", () => {
    const le = parseJpegExifDate(buildJpegWithExif("2026:11:29 14:30:15", true));
    expect(le?.toISOString()).toBe("2026-11-29T07:30:15.000Z");

    const be = parseJpegExifDate(buildJpegWithExif("2026:11:29 14:30:15", false));
    expect(be?.toISOString()).toBe("2026-11-29T07:30:15.000Z");
  });

  it("returns undefined on non-JPEG bytes", () => {
    expect(parseJpegExifDate(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeUndefined();
  });
});
