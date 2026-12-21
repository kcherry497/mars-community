import { describe, expect, test } from "bun:test";
import { autoTitle } from "./sessions.ts";

describe("autoTitle", () => {
  test("short first line is used as-is, markdown stripped", () => {
    expect(autoTitle("## **Plan** the trip\nmore")).toBe("Plan the trip");
  });
  test("long text is cut at a word boundary with an ellipsis", () => {
    const t = autoTitle("Write a 2500-word essay on the history of telephone switching, from manual switchboards to softswitches.")!;
    expect(t.length).toBeLessThanOrEqual(61);
    expect(t.endsWith("…")).toBe(true);
    expect(t).toBe("Write a 2500-word essay on the history of telephone…");
  });
  test("empty text falls back to the first attachment name", () => {
    expect(autoTitle("   ", ["invoice.png"])).toBe("invoice.png");
    expect(autoTitle("", [])).toBeNull();
  });
});
