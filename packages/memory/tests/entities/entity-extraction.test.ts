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

  it("reads long hyphenated text without a slash in linear time", () => {
    const fastest = (text: string) =>
      Math.min(
        ...Array.from({ length: 5 }, () => {
          const start = process.cpuUsage().user;
          extractEntityMentions(text);
          return process.cpuUsage().user - start;
        }),
      );

    // Eight times the text takes 64 times as long when the time is quadratic.
    expect(fastest("a-".repeat(40_000))).toBeLessThan(
      24 * Math.max(fastest("a-".repeat(5_000)), 500),
    );
    expect(extractEntityMentions("./src/a-b.ts, ../x/y.md and /etc/hosts").map((m) => m.text)).toEqual(
      ["src/a-b.ts", "x/y.md", "etc/hosts"],
    );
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
