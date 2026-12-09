import { describe, expect, it } from "vitest";
import { batchEditCriteria, bulkApproveReports, changeTeacherProfile, parseProfileChanges, readTeacherView } from "../src/teacherextras.js";
import { ValidationError } from "../src/validate.js";
import type { TmsSession } from "../src/session.js";

const ref = { studentId: 1, sessionId: 2, bookId: 3 };

function fakeReports(initial: Array<{ id: number; status: string; criterias?: any[] }>) {
  const state = structuredClone(initial);
  const calls: Array<{ method: string; path: string; json?: any }> = [];
  const s = {
    async api(path: string) {
      calls.push({ method: "GET", path });
      if (path.endsWith("/report")) return { status: 200, body: { data: state.map((x) => ({ id: x.id, name: "R" + x.id, status: x.status })) } };
      const id = Number(path.split("/").pop());
      const r = state.find((x) => x.id === id);
      return { status: 200, body: { data: { id, name: "R" + id, status: r?.status, learning_session_book_meeting_journals: [{ id: 9 }], criterias: r?.criterias ?? [], summary: { lesson_from: 1, lesson_until: 8 }, teacher: null } } };
    },
    async apiSend(method: string, path: string, o: { json?: any } = {}) {
      calls.push({ method, path, json: o.json });
      const id = Number(path.split("/").slice(-2)[0] === "report" ? path.split("/").pop() : path.split("/").slice(-2)[0]);
      const r = state.find((x) => x.id === id);
      if (r && o.json?.status) r.status = o.json.status;
      return { status: 200, body: {} };
    },
  } as unknown as TmsSession;
  return { s, calls };
}

describe("parseProfileChanges", () => {
  it("accepts valid email, phone and address", () => {
    expect(parseProfileChanges({ email: "a@b.co", phone_code: "+62", phone_number: "81234567", address: { city: "Surabaya" } })).toMatchObject({
      email: "a@b.co",
      phone_code: "+62",
      phone_number: "81234567",
    });
  });
  it("refuses a bad email, phone or empty change", () => {
    expect(() => parseProfileChanges({ email: "nope" })).toThrow(ValidationError);
    expect(() => parseProfileChanges({ phone_code: "62", phone_number: "81234567" })).toThrow(ValidationError);
    expect(() => parseProfileChanges({ phone_code: "+62", phone_number: "0812 345" })).toThrow(ValidationError);
    expect(() => parseProfileChanges({})).toThrow(ValidationError);
  });
});

describe("changeTeacherProfile", () => {
  const profile = { id: 7, name: "T", email: "old@x.co", branches: [], skills: [], phone: { id: 5, code: "+62", number: "1" }, address: { id: 2, city: "A" } };
  const s = {
    async api() {
      return { status: 200, body: { data: structuredClone(profile) } };
    },
    async apiSend() {
      return { status: 200, body: {} };
    },
  } as unknown as TmsSession;
  it("previews without saving", async () => {
    const r = await changeTeacherProfile(s, { email: "new@x.co" }, false);
    expect(r.changed).toBe(false);
  });
});

describe("bulkApproveReports", () => {
  it("previews and skips approved reports", async () => {
    const { s, calls } = fakeReports([{ id: 1, status: "waiting_approval" }, { id: 2, status: "approved" }]);
    const r = await bulkApproveReports(s, ref, [1, 2, 3], false);
    expect(r.changed).toBe(false);
    expect(r.plan.map((x: any) => x.ok)).toEqual([true, false, false]);
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });
  it("approves only the waiting ones on confirm and verifies", async () => {
    const { s, calls } = fakeReports([{ id: 1, status: "waiting_approval" }, { id: 2, status: "approved" }]);
    const r = await bulkApproveReports(s, ref, [1, 2], true);
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.path)).toEqual(["/api/tms/student/1/learning-session/2/book/3/report/1/update-status"]);
    expect(r.verified).toEqual([{ report_id: 1, verified: true }]);
  });
});

describe("batchEditCriteria", () => {
  it("skips reports without the criterion and previews the rest", async () => {
    const { s, calls } = fakeReports([
      { id: 1, status: "waiting_approval", criterias: [{ id: 50, criteria_id: 11, score: 80, note: "a" }] },
      { id: 2, status: "waiting_approval", criterias: [{ id: 60, criteria_id: 12, score: 70, note: "b" }] },
    ]);
    const r = await batchEditCriteria(s, ref, [1, 2], 11, { score: 95 }, false);
    expect(r.plan[0]).toMatchObject({ ok: true, row_id: 50, after: { score: 95, note: "a" } });
    expect(r.plan[1].ok).toBe(false);
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });
  it("refuses an empty change", async () => {
    const { s } = fakeReports([]);
    await expect(batchEditCriteria(s, ref, [1], 11, {}, false)).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("readTeacherView", () => {
  it("only calls whitelisted GET paths and drops empty query values", async () => {
    const calls: Array<{ path: string; query: any }> = [];
    const s = {
      async api(path: string, query: any) {
        calls.push({ path, query });
        return { status: 200, body: { data: [] } };
      },
    } as unknown as TmsSession;
    await readTeacherView(s, "schedule", { start_date: "2026-12-01", end_date: undefined, limit: 10 });
    expect(calls[0]).toEqual({ path: "/api/tms/schedule", query: { start_date: "2026-12-01", limit: 10 } });
  });
});
