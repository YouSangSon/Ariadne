import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => fs.readFileSync(file, "utf8");

function sourceEvents(): string[] {
  const events = new Set<string>();
  for (const file of fs.readdirSync("src", { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".ts")) continue;
    // `event: a ? "x.y" : "x.z"` names two, and refused requests go through warn("x.y", ...).
    for (const [, value = ""] of read(path.join("src", file)).matchAll(/(?:\bevent:|\bwarn\()([^,}]*)/g)) {
      for (const [, name = ""] of value.matchAll(/"([a-z_]+\.[a-z_]+)"/g)) events.add(name);
    }
  }
  return [...events].sort();
}

const RULES = read("docs/prometheus-alerts.example.yml");

describe("operations documents", () => {
  it.each(["docs/operations.md", "docs/operations.ko.md"])("%s lists every log event and no other", (file) => {
    const listed = [...read(file).matchAll(/^\| `([a-z_]+\.[a-z_]+)` \| (?:info|warn|error) \|/gm)].map((match) => match[1]);
    expect(listed.sort()).toEqual(sourceEvents());
  });

  it("alerts only on series that the server has, and links to sections that exist", () => {
    const metrics = read("src/interfaces/http/metrics.ts");
    const names = new Set(RULES.match(/\bakasha_[a-z_]+/g));
    expect(names.size).toBeGreaterThan(4);
    for (const name of names) expect(metrics).toContain(`# TYPE ${name} `);

    const headings = [...read("docs/operations.md").matchAll(/^#+ (.+)$/gm)].map(([, title = ""]) =>
      title.toLowerCase().replace(/[^\w -]/g, "").replaceAll(" ", "-"));
    const links = [...RULES.matchAll(/runbook: docs\/operations\.md#(\S+)/g)].map((match) => match[1]);
    expect(links).toHaveLength(RULES.match(/- alert:/g)?.length ?? 0);
    for (const link of links) expect(headings).toContain(link);
  });

  it("never sends a public default key to Qdrant", () => {
    for (const file of ["operations", "self-hosted-operations", "deployment", "migrations/openai-to-transformers"]) {
      for (const suffix of [".md", ".ko.md"]) expect(read(`docs/${file}${suffix}`)).not.toContain(":-local-qdrant-key");
    }
  });
});
