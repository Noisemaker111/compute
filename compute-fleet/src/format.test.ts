import { describe, expect, it } from "vitest";
import { diskHealthLevel } from "./format";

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
});

