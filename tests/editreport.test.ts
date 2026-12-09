import { describe, expect, it } from "vitest";
import { buildReportBody, editReport, parseReportEdit } from "../src/editreport.js";
import { ApiError, type TmsSession } from "../src/session.js";
import { ValidationError } from "../src/validate.js";

const ref = { studentId: 1, sessionId: 2, bookId: 3 };

// Fake portal: one report with two criteria rows. A PATCH updates the fake when it is accepted.
function fakeSession(opts: { patchStatus?: number; ignorePatch?: boolean } = {}) {
  const state = {
    report: {
      id: 77,
      name: "Lesson 1 - Lesson 8",
      teacher: null as null | { id: number; name: string },
      learning_session_book_meeting_journals: [{ id: 10 }, { id: 11 }],
      criterias: [
        { id: 500, criteria_id: 11, score: 90, note: "Good." },
        { id: 501, criteria_id: 12, score: 80, note: "Okay." },
      ],
    },
  };
  const calls: Array<{ method: string; path: string; json?: any }> = [];
  const s = {
    async api(path: string) {
      calls.push({ method: "GET", path });
      return { status: 200, body: { data: structuredClone(state.report) } };
    },
    async apiSend(method: string, path: string, o: { json?: any } = {}) {
      calls.push({ method, path, json: o.json });
      if (opts.patchStatus) return { status: opts.patchStatus, body: { message: "no" } };
      if (!opts.ignorePatch) {
        const j = o.json;
        if (j.teacher_id !== undefined) state.report.teacher = { id: j.teacher_id, name: "Teacher" };
        for (const c of j.criterias) {
          const row = state.report.criterias.find((x) => x.id === c.id);
          if (row) Object.assign(row, { score: c.score, note: c.note });
        }
      }
      return { status: 200, body: {} };
    },
  } as unknown as TmsSession;
  return { s, calls };
}

describe("parseReportEdit", () => {
  it("accepts a teacher id and criteria changes", () => {
    expect(parseReportEdit({ teacher_id: 9, criterias: [{ id: 500, score: 95 }] })).toEqual({
      teacher_id: 9,
      criterias: [{ id: 500, score: 95, note: undefined }],
    });
  });
  it("refuses an empty change", () => {
    expect(() => parseReportEdit({})).toThrow(ValidationError);
  });
  it("refuses a bad teacher id", () => {
    expect(() => parseReportEdit({ teacher_id: 0 })).toThrow(ValidationError);
    expect(() => parseReportEdit({ teacher_id: 1.5 })).toThrow(ValidationError);
  });
  it("refuses a score out of range", () => {
    expect(() => parseReportEdit({ criterias: [{ id: 500, score: 101 }] })).toThrow(ValidationError);
  });
});

describe("buildReportBody", () => {
  it("keeps journal ids and criteria as they are, merging the change", () => {
    const detail = {
      id: 77,
      name: "x",
      learning_session_book_meeting_journals: [{ id: 10 }],
      criterias: [{ id: 500, criteria_id: 11, score: 90, note: "Good." }],
    };
    expect(buildReportBody(detail, { teacher_id: 9, criterias: [{ id: 500, score: 95 }] })).toEqual({
      learning_session_book_meeting_journal_ids: [10],
      criterias: [{ id: 500, criteria_id: 11, score: 95, note: "Good." }],
      teacher_id: 9,
    });
  });
  it("refuses a criteria row the report does not have", () => {
    const detail = { id: 77, name: "x", learning_session_book_meeting_journals: [{ id: 10 }], criterias: [] };
    expect(() => buildReportBody(detail, { criterias: [{ id: 999, score: 1 }] })).toThrow(ValidationError);
  });
});

describe("editReport", () => {
  it("previews without sending anything", async () => {
    const { s, calls } = fakeSession();
    const r = await editReport(s, ref, 77, { teacher_id: 9 }, false);
    expect(r.changed).toBe(false);
    expect(r.before.teacher).toBeNull();
    expect(calls.some((c) => c.method !== "GET")).toBe(false);
  });

  it("sends one PATCH on confirm and verifies the teacher", async () => {
    const { s, calls } = fakeSession();
    const r = await editReport(s, ref, 77, { teacher_id: 9 }, true);
    expect(r).toMatchObject({ changed: true, verified: true });
    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch?.path.endsWith("/report/77")).toBe(true);
    expect(patch?.json.learning_session_book_meeting_journal_ids).toEqual([10, 11]);
    expect(patch?.json.teacher_id).toBe(9);
  });

  it("verifies a criteria note and score change", async () => {
    const { s } = fakeSession();
    const r = await editReport(s, ref, 77, { criterias: [{ id: 501, score: 85, note: "Better." }] }, true);
    expect(r).toMatchObject({ changed: true, verified: true });
  });

  it("reports not verified when the portal ignores the change", async () => {
    const { s } = fakeSession({ ignorePatch: true });
    const r = await editReport(s, ref, 77, { teacher_id: 9 }, true);
    expect(r).toMatchObject({ changed: true, verified: false });
  });

  it("throws on a portal refusal", async () => {
    const { s } = fakeSession({ patchStatus: 422 });
    await expect(editReport(s, ref, 77, { teacher_id: 9 }, true)).rejects.toBeInstanceOf(ApiError);
  });
});
