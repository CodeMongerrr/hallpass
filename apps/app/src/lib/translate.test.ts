import { describe, expect, it } from "vitest";
import { DICT, LANGS, PHRASES, dueInWords, t } from "./translate";

describe("parent translation dictionary", () => {
  it("has every phrase in every language, with the same placeholders as English", () => {
    const holes = (x: string) => [...x.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).filter((k) => k !== "pieces").sort();
    for (const [lang] of LANGS) for (const p of PHRASES) {
      expect(DICT[lang][p], `${lang}.${p}`).toBeTruthy();
      expect(holes(DICT[lang][p]), `${lang}.${p}`).toEqual(holes(DICT.en[p]));
    }
  });
  it("fills values and English plurals", () => {
    expect(t("en", "behind", { name: "Riya", n: 1 })).toBe("Riya has 1 piece of work past the due date. The teacher already knows.");
    expect(t("en", "behind", { name: "Riya", n: 2 })).toContain("2 pieces");
    expect(t("hi", "handedIn", { done: 2, total: 4 })).toBe("इस हफ़्ते 4 में से 2 जमा किए।");
  });
  it("writes due dates in the chosen language and says when they're late", () => {
    const due = new Date(2026, 11, 10, 9, 0).getTime();
    expect(dueInWords("en", due, false, due - 1000)).toMatch(/^due Thursday/);
    expect(dueInWords("hi", due, false, due + 1000)).toContain("अब देर हो चुकी है");
    expect(dueInWords("hi", due, true, due + 1000)).not.toContain("देर"); // handed in: never "late"
  });
});
