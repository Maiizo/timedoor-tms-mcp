import { describe, expect, it } from "vitest";
import { buildProfileBody, changeTeacherName, parseNewName } from "../src/teacherprofile.js";
import { ValidationError } from "../src/validate.js";
import type { TmsSession } from "../src/session.js";

const profile = {
  id: 7001,
  name: "Old Name",
  email: "t@example.test",
  branches: [{ id: 3, name: "Branch" }],
  skills: [11, 12],
  phone: { id: 90, code: "+60", number: "123" },
  address: { id: 5, address: "Street", country: "X" },
};

function fake() {
  const state = { profile: structuredClone(profile) };
  const calls: Array<{ method: string; path: string; json?: any }> = [];
  const s = {
    async api(path: string) {
      calls.push({ method: "GET", path });
      return { status: 200, body: { data: structuredClone(state.profile) } };
    },
    async apiSend(method: string, path: string, o: { json?: any } = {}) {
      calls.push({ method, path, json: o.json });
      state.profile.name = o.json.name;
      return { status: 200, body: {} };
    },
  } as unknown as TmsSession;
  return { s, calls };
}

describe("parseNewName", () => {
  it("trims and collapses spaces", () => {
    expect(parseNewName("  Ada   Lovelace ")).toBe("Ada Lovelace");
  });
  it("refuses too short and non text", () => {
    expect(() => parseNewName("A")).toThrow(ValidationError);
    expect(() => parseNewName(5)).toThrow(ValidationError);
  });
});

describe("buildProfileBody", () => {
  it("keeps the profile shape the portal form sends", () => {
    const body = buildProfileBody(profile, "New Name");
    expect(body).toMatchObject({ name: "New Name", branch_ids: [3], course_ids: [11, 12], phones: [{ id: 90, code: "+60", number: "123" }] });
    expect(body).not.toHaveProperty("skills");
    expect(body).not.toHaveProperty("branches");
  });
});

describe("changeTeacherName", () => {
  it("previews without a PATCH", async () => {
    const { s, calls } = fake();
    const r = await changeTeacherName(s, "New Name", false);
    expect(r).toMatchObject({ changed: false, before_name: "Old Name", after_name: "New Name" });
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });
  it("sends one PATCH on confirm and verifies", async () => {
    const { s, calls } = fake();
    const r = await changeTeacherName(s, "New Name", true);
    expect(r).toMatchObject({ changed: true, verified: true, now_name: "New Name" });
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
  });
  it("refuses when the name is already set", async () => {
    const { s } = fake();
    await expect(changeTeacherName(s, "Old Name", true)).rejects.toBeInstanceOf(ValidationError);
  });
});
