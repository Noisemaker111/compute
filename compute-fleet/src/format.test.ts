import { describe, expect, it } from "vitest";
import { diskHealthLevel, formatAgo, formatLocalClock, thermalLevel } from "./format";

describe("diskHealthLevel", () => {
  it("does not flag 160 GB free on a 1.8 TB drive", () => {
    expect(diskHealthLevel(160, 1863)).toBe("ok");
  });
  it("is critical under 25 GB, or under 5% while under 80 GB", () => {
    expect(diskHealthLevel(20, 2000)).toBe("critical");
    expect(diskHealthLevel(70, 1863)).toBe("critical");
    expect(diskHealthLevel(85, 1863)).toBe("low");
  });
  it("is low under 60 GB, or under 10% while under 120 GB", () => {
    expect(diskHealthLevel(50, 200)).toBe("low");
    expect(diskHealthLevel(110, 1863)).toBe("low");
    expect(diskHealthLevel(130, 1863)).toBe("ok");
    expect(diskHealthLevel(100, 250)).toBe("ok");
  });
  it("treats unknown as ok", () => {
    expect(diskHealthLevel(null, null)).toBe("ok");
  });
});

describe("thermalLevel", () => {
  it("reads cool / warm / hot against the ceiling", () => {
    expect(thermalLevel(31, 85)).toBe("cool");
    expect(thermalLevel(68, 85)).toBe("warm");
    expect(thermalLevel(85, 85)).toBe("hot");
    expect(thermalLevel(null, 85)).toBeNull();
  });
});

describe("local clock", () => {
  it("formats 12-hour local time", () => {
    const ms = new Date(2026, 11, 10, 0, 39, 7).getTime();
    expect(formatLocalClock(ms)).toBe("12:39 AM");
    expect(formatLocalClock(ms, { seconds: true, zone: true })).toMatch(/^12:39:07 AM \S+/);
  });
  it("says how long ago", () => {
    const now = Date.parse("2026-12-10T06:00:00Z");
    expect(formatAgo("2026-12-10T05:59:30Z", now)).toBe("just now");
    expect(formatAgo("2026-12-10T05:53:00Z", now)).toBe("7 min ago");
    expect(formatAgo("2026-12-10T03:00:00Z", now)).toBe("3 h ago");
  });
});
