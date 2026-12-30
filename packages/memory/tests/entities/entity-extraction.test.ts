import { describe, expect, it } from "vitest";
import {
  entityOverlapScore,
  extractEntityMentions,
} from "../../src/domain/policies/entity-extraction.js";

describe("entity extraction", () => {
  it("extracts code symbols, paths, dates, urls, and proper nouns", () => {
    const mentions = extractEntityMentions(
      "QDRANT_SNAPSHOT_TIMEOUT in docs/operations.md affected Postgres on 2026-06-26; see https://example.com/runbook.",
    );

    expect(mentions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "code_symbol",
          normalized: "qdrant_snapshot_timeout",
        }),
        expect.objectContaining({
          kind: "path",
          normalized: "docs/operations.md",
        }),
        expect.objectContaining({
          kind: "date",
          normalized: "2026-06-26",
        }),
        expect.objectContaining({
          kind: "url",
          normalized: "https://example.com/runbook",
        }),
        expect.objectContaining({
          kind: "proper_noun",
          normalized: "postgres",
        }),
      ]),
    );
  });

  it("rejects direct non-string text inputs before extraction", () => {
    expect(() =>
      extractEntityMentions(["QDRANT"] as unknown as string),
    ).toThrow("extractEntityMentions text must be a string");
  });

  it.each([
    ["hyphens without a slash", (count: number) => "a-".repeat(count)],
    ["an address of commas", (count: number) => `http://a${",".repeat(count)}b`],
    ["an address of slashes", (count: number) => `http://a${"/".repeat(count)}b`],
  ])("reads long text in linear time: %s", (_name, long) => {
    const fastest = (text: string) =>
      Math.min(
        ...Array.from({ length: 5 }, () => {
          const start = process.cpuUsage().user;
          extractEntityMentions(text);
          return process.cpuUsage().user - start;
        }),
      );

    // Eight times the text takes 64 times as long when the time is quadratic.
    expect(fastest(long(40_000))).toBeLessThan(24 * Math.max(fastest(long(5_000)), 500));
    expect(extractEntityMentions("./src/a-b.ts, ../x/y.md and /etc/hosts").map((m) => m.text)).toEqual(
      ["src/a-b.ts", "x/y.md", "etc/hosts"],
    );
  });

  it.each([
    ["https://example.com/a,", "https://example.com/a"],
    ["https://example.com/a//.;,", "https://example.com/a"],
    ["https://example.com/a,/", "https://example.com/a,"],
    ["https://example.com/a,b", "https://example.com/a,b"],
  ])("trims the end of the address %s", (text, normalized) => {
    expect(extractEntityMentions(text)).toContainEqual({ text, normalized, kind: "url" });
  });

  it("scores overlap by normalized entity identity", () => {
    const overlap = entityOverlapScore(
      "Why did QDRANT_SNAPSHOT_TIMEOUT happen in docs/operations.md?",
      "Runbook docs/operations.md says QDRANT_SNAPSHOT_TIMEOUT means retry cleanup.",
    );

    expect(overlap.score).toBeGreaterThan(0.5);
    expect(overlap.matched.map((mention) => mention.normalized)).toEqual(
      expect.arrayContaining(["qdrant_snapshot_timeout", "docs/operations.md"]),
    );
  });

  it("rejects direct non-string left text inputs before overlap scoring", () => {
    expect(() =>
      entityOverlapScore(123 as unknown as string, "docs/operations.md"),
    ).toThrow("entityOverlapScore leftText must be a string");
  });

  it("rejects direct non-string right text inputs before overlap scoring", () => {
    expect(() =>
      entityOverlapScore("docs/operations.md", null as unknown as string),
    ).toThrow("entityOverlapScore rightText must be a string");
  });
});
