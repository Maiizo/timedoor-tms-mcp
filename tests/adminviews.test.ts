import { describe, expect, it } from "vitest";
import { checkAccess, parseAdminId, readAdminDetail, readAdminView } from "../src/adminviews.js";
import { ApiError, type TmsSession } from "../src/session.js";
import { ValidationError } from "../src/validate.js";

function fake(status: number) {
  const calls: Array<{ path: string; query: any }> = [];
  const s = {
    async api(path: string, query: any) {
      calls.push({ path, query });
      return { status, body: { data: [] } };
    },
  } as unknown as TmsSession;
  return { s, calls };
}

describe("parseAdminId", () => {
  it("accepts positive ids and refuses others", () => {
    expect(parseAdminId(42)).toBe("42");
    expect(() => parseAdminId("../x")).toThrow(ValidationError);
    expect(() => parseAdminId(0)).toThrow(ValidationError);
  });
});

describe("readAdminView", () => {
  it("reads only the whitelisted GET paths and drops empty query values", async () => {
    const { s, calls } = fake(200);
    await readAdminView(s, "teachers", { search: "", limit: 5 });
    expect(calls[0]).toEqual({ path: "/api/cms/teacher", query: { limit: 5 } });
  });
  it("explains a 403 without leaking details", async () => {
    const { s } = fake(403);
    await expect(readAdminView(s, "roles", {})).rejects.toThrow(/not allowed/);
  });
});

describe("readAdminDetail", () => {
  it("builds the detail path from a validated id", async () => {
    const { s, calls } = fake(200);
    await readAdminDetail(s, "role", 7);
    expect(calls[0].path).toBe("/api/cms/privilege/role/7");
  });
  it("maps 404 to a clear error", async () => {
    const { s } = fake(404);
    await expect(readAdminDetail(s, "teacher", 9)).rejects.toBeInstanceOf(ApiError);
  });
});

describe("detail views for branch and admin", () => {
  it("builds the branch and admin detail paths", async () => {
    const { s, calls } = fake(200);
    await readAdminDetail(s, "branch", 367);
    await readAdminDetail(s, "admin", 4);
    expect(calls.map((c) => c.path)).toEqual(["/api/cms/branch/367", "/api/cms/admin/4"]);
  });
});

describe("checkAccess", () => {
  it("reports each part separately, so one refusal does not hide the rest", async () => {
    const s = {
      async api(path: string) {
        if (path.startsWith("/api/cms/teacher/")) return { status: 200, body: { data: { id: 5, name: "T" } } };
        if (path.startsWith("/api/cms/admin/")) return { status: 403, body: {} };
        return { status: 200, body: { data: [{ id: 1, name: "Role" }] } };
      },
    } as unknown as TmsSession;
    const r = await checkAccess(s, 5);
    expect(r.teacher_account).toMatchObject({ ok: true });
    expect(r.admin_account).toMatchObject({ ok: false, status: 403 });
    expect(r.roles_list).toMatchObject({ ok: true });
  });
});
