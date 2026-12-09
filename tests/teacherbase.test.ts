import { describe, expect, it } from "vitest";
import { markNotificationsRead, readTeacherBase } from "../src/teacherbase.js";
import { ValidationError } from "../src/validate.js";
import type { TmsSession } from "../src/session.js";

function fake(status = 200) {
  const calls: Array<{ method: string; path: string; query?: any; json?: any }> = [];
  const s = {
    async api(path: string, query: any) {
      calls.push({ method: "GET", path, query });
      return { status, body: { data: [] } };
    },
    async apiSend(method: string, path: string, o: { json?: any } = {}) {
      calls.push({ method, path, json: o.json });
      return { status: 200, body: {} };
    },
  } as unknown as TmsSession;
  return { s, calls };
}

describe("readTeacherBase", () => {
  it("reads a fixed view with its allowed query only", async () => {
    const { s, calls } = fake();
    await readTeacherBase(s, "notifications", undefined, { page: 2, is_read: "false", search: "" });
    expect(calls[0]).toEqual({ method: "GET", path: "/api/common/notification", query: { page: 2, is_read: "false" } });
  });
  it("refuses a query parameter the view does not take", async () => {
    const { s } = fake();
    await expect(readTeacherBase(s, "countries", undefined, { state_id: 3 })).rejects.toBeInstanceOf(ValidationError);
  });
  it("needs an id for id-based views and checks it", async () => {
    const { s, calls } = fake();
    await expect(readTeacherBase(s, "student_notes", undefined, {})).rejects.toBeInstanceOf(ValidationError);
    await readTeacherBase(s, "student_notes", 93251, {});
    expect(calls[0].path).toBe("/api/cms/student/93251/note");
  });
  it("refuses an unknown view", async () => {
    const { s } = fake();
    await expect(readTeacherBase(s, "../secret", undefined, {})).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("markNotificationsRead", () => {
  it("previews without a PATCH", async () => {
    const { s, calls } = fake();
    const r = await markNotificationsRead(s, [1, 2], false);
    expect(r.changed).toBe(false);
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });
  it("sends the ids on confirm and the all route for all", async () => {
    const { s, calls } = fake();
    await markNotificationsRead(s, [1, 2], true);
    await markNotificationsRead(s, "all", true);
    expect(calls.map((c) => [c.method, c.path])).toEqual([
      ["PATCH", "/api/common/notification/read"],
      ["PATCH", "/api/common/notification/read-all"],
    ]);
  });
});

describe("teacher read views with two ids and new query names", () => {
  it("builds the event attendance path from two ids", async () => {
    const { s, calls } = fake();
    await readTeacherBase(s, "event_attendance", undefined, {}, undefined).catch(() => undefined);
    await readTeacherBase(s, "event_attendance", 10, {}, 20);
    expect(calls.at(-1)?.path).toBe("/api/tms/event/10/attendance/20");
  });
  it("accepts date range query names for time off", async () => {
    const { s, calls } = fake();
    await readTeacherBase(s, "schedule_time_off", undefined, { start_date: "2026-12-01", end_date: "2026-12-07" });
    expect(calls.at(-1)).toMatchObject({ path: "/api/tms/schedule/time-off", query: { start_date: "2026-12-01", end_date: "2026-12-07" } });
  });
  it("still refuses a query name the view does not take", async () => {
    const { s } = fake();
    await expect(readTeacherBase(s, "dashboard_quests", undefined, { page: 1 })).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("required query names", () => {
  it("refuses time off list without a date", async () => {
    const { s } = fake();
    await expect(readTeacherBase(s, "time_off_list", undefined, {})).rejects.toBeInstanceOf(ValidationError);
    await readTeacherBase(s, "time_off_list", undefined, { date: "2026-12-01" });
  });
});
