import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bypassOldJournals, DUMMY_PNG_BYTES, formatJournalHtml, parseBypassInput, parseWriteJournalInput, pickBypassScores, writeJournal } from "../src/journalwrite.js";
import { TmsSession, type FetchLike, type SessionConfig } from "../src/session.js";

async function makeSession(handler: (req: { method: string; url: string; body?: unknown }) => { status: number; body: unknown } | undefined) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tms-jw-"));
  const cfg: SessionConfig = {
    username: "teacher.user",
    password: "secret",
    baseUrl: "https://x.test",
    headless: true,
    sessionFile: path.join(dir, "session.json"),
    branchId: "367",
  };
  await fs.writeFile(
    cfg.sessionFile,
    JSON.stringify({ baseUrl: cfg.baseUrl, username: cfg.username, accessToken: "AT1", savedAt: new Date().toISOString() }),
  );
  const calls: Array<{ method: string; url: string; headers: Record<string, string>; formFields?: Record<string, unknown> }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const method = init.method ?? "GET";
    const headers: Record<string, string> = {};
    if (init.headers) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) headers[k.toLowerCase()] = v;
    }
    let formFields: Record<string, unknown> | undefined;
    if (init.body instanceof FormData) {
      formFields = {};
      for (const [k, v] of init.body.entries()) {
        formFields[k] = v instanceof Blob ? `<Blob:${v.type}:${v.size}>` : v;
      }
    }
    calls.push({ method, url, headers, formFields });
    const out = handler({ method, url, body: init.body }) ?? { status: 404, body: { message: "not found" } };
    return new Response(JSON.stringify(out.body), { status: out.status, headers: { "content-type": "application/json" } });
  };
  return {
    session: new TmsSession(cfg, fetchImpl),
    calls,
    cleanup: () => fs.rm(dir, { recursive: true, force: true }),
  };
}

describe("formatJournalHtml", () => {
  it("wraps plain text in <p> tags and preserves existing <p> HTML", () => {
    expect(formatJournalHtml("Amy worked on Kodu today.")).toBe("<p>Amy worked on Kodu today.</p>");
    expect(formatJournalHtml("<p>Already HTML</p>")).toBe("<p>Already HTML</p>");
    expect(formatJournalHtml("Check 1 < 2 & 3 > 1")).toBe("<p>Check 1 &lt; 2 &amp; 3 &gt; 1</p>");
  });
});

describe("writeJournal (custom teacher_note + parent note)", () => {
  it("previews without writing and saves multipart with custom note when confirm=true, never sending to parent", async () => {
    let savedStatus = "draft";
    const { session, calls, cleanup } = await makeSession((req) => {
      if (req.url.endsWith("/meeting-history/500")) {
        return { status: 200, body: { data: { id: 500, date: "2026-11-21", activities: [{ id: 10, score: 90 }] } } };
      }
      if (req.url.endsWith("/meeting-history/500/journal") && req.method === "GET") {
        return {
          status: 200,
          body: {
            data: {
              status: savedStatus,
              evidence_photos: [{ id: 1, file: "photos/class.jpg" }],
              activities: [{ id: 10, score: 90 }],
            },
          },
        };
      }
      if (req.url.endsWith("/meeting-history/500/journal") && req.method === "POST") {
        savedStatus = "created";
        return { status: 200, body: { data: { status: "created" } } };
      }
      return undefined;
    });
    try {
      const input = parseWriteJournalInput({
        student_id: 66026,
        learning_session_id: 69252,
        book_id: 210568,
        meeting_id: 500,
        teacher_note: "Amy worked on Cycle Race in Kodu today.",
        note: "Amy has started learning about making a racing game in Kodu. She followed the activity well and practiced algorithms and events.",
        status: "created",
      });

      const preview = await writeJournal(session, input, false);
      expect(preview.saved).toBe(false);
      expect(preview.will_send_to_parent).toBe(false);
      expect(preview.style_warnings).toEqual([]);
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);

      const saved = await writeJournal(session, input, true);
      expect(saved.saved).toBe(true);
      expect(saved.verified).toBe(true);
      expect(saved.sent_to_parent).toBe(false);

      const post = calls.find((c) => c.method === "POST")!;
      expect(post.headers["x-branch-id"]).toBe("367");
      expect(post.formFields?.status).toBe("created");
      expect(post.formFields?.teacher_note).toBe("Amy worked on Cycle Race in Kodu today.");
      expect(post.formFields?.note).toBe(
        "<p>Amy has started learning about making a racing game in Kodu. She followed the activity well and practiced algorithms and events.</p>",
      );
      expect(calls.some((c) => c.url.includes("send-journal"))).toBe(false);
    } finally {
      await cleanup();
    }
  });

  it("refuses to edit an already-sent journal", async () => {
    const { session, cleanup } = await makeSession((req) => {
      if (req.url.endsWith("/meeting-history/501")) return { status: 200, body: { data: { id: 501, date: "2026-11-21" } } };
      if (req.url.endsWith("/meeting-history/501/journal")) {
        return { status: 200, body: { data: { status: "sent", sent_at: "2026-11-21T10:00:00Z" } } };
      }
      return undefined;
    });
    try {
      const input = parseWriteJournalInput({
        student_id: 66026,
        learning_session_id: 69252,
        book_id: 210568,
        meeting_id: 501,
        teacher_note: "test",
        note: "test note",
        status: "draft",
      });
      await expect(writeJournal(session, input, true)).rejects.toThrow(/already been SENT/i);
    } finally {
      await cleanup();
    }
  });
});

describe("bypassOldJournals (strict pre-November safety cutoff)", () => {
  it("STRICTLY refuses meetings on or after 2026-11-01 even with confirm=true", async () => {
    const { session, calls, cleanup } = await makeSession((req) => {
      if (req.url.endsWith("/meeting-history/900")) {
        return { status: 200, body: { data: { id: 900, name: "Meeting 20", date: "2026-11-01", activities: [] } } };
      }
      if (req.url.endsWith("/meeting-history/900/journal")) return { status: 404, body: {} };
      return undefined;
    });
    try {
      const input = parseBypassInput({
        student_id: 66026,
        learning_session_id: 69252,
        book_id: 210568,
        meeting_id: 900,
      });
      const out = await bypassOldJournals(session, input, true);
      expect(out.bypassed).toBe(0);
      expect(out.refused_after_cutoff).toHaveLength(1);
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
    } finally {
      await cleanup();
    }
  });

  it("bypasses pre-November meetings with placeholder 'a' + 1x1 PNG + status='created' and NEVER sends to parent", async () => {
    let created = false;
    const { session, calls, cleanup } = await makeSession((req) => {
      if (req.url.endsWith("/meeting-history/489521")) {
        return { status: 200, body: { data: { id: 489521, name: "Meeting 1", date: "2026-06-17", activities: [{ id: 1, score: 0 }] } } };
      }
      if (req.url.endsWith("/meeting-history/489521/journal") && req.method === "GET") {
        return created ? { status: 200, body: { data: { status: "created", sent_at: null } } } : { status: 404, body: {} };
      }
      if (req.url.endsWith("/meeting-history/489521/journal") && req.method === "POST") {
        created = true;
        return { status: 200, body: { data: { status: "created" } } };
      }
      return undefined;
    });
    try {
      const input = parseBypassInput({
        student_id: 66026,
        learning_session_id: 69252,
        book_id: 210568,
        meeting_id: 489521,
      });
      const out = await bypassOldJournals(session, input, true);
      expect(out.bypassed).toBe(1);
      expect(out.will_send_to_parent).toBe(false);
      const post = calls.find((c) => c.method === "POST")!;
      expect(post.formFields?.teacher_note).toBe("a");
      expect(post.formFields?.note).toBe("<p>a</p>");
      expect(post.formFields?.status).toBe("created");
      expect(post.formFields?.evidence_photos).toBe(`<Blob:image/png:${DUMMY_PNG_BYTES.length}>`);
      expect(JSON.parse(String(post.formFields?.learning_session_book_meeting_activities))).toEqual([{ id: 1, score: 100 }]);
      expect(calls.some((c) => c.url.includes("send-journal"))).toBe(false);
    } finally {
      await cleanup();
    }
  });

  it("pickBypassScores keeps mostly 100s with dips scaled by student performance", () => {
    const high = pickBypassScores(8, "high", 1);
    expect(high.filter((s) => s === 100)).toHaveLength(6);
    expect(high.filter((s) => s < 100).every((s) => s === 90 || s === 95)).toBe(true);

    const med = pickBypassScores(8, "medium", 2);
    expect(med.filter((s) => s === 100)).toHaveLength(5);
    expect(med.filter((s) => s < 100).every((s) => s >= 85 && s <= 95)).toBe(true);

    const low = pickBypassScores(8, "low", 3);
    expect(low.filter((s) => s < 100).length).toBeGreaterThanOrEqual(5);
  });
});
