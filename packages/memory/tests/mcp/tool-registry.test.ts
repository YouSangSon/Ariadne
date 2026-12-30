import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createToolHandlers } from "../../src/mcp/tool-handlers.js";
import { createToolRegistry } from "../../src/composition/runtime/tool-registry.js";

describe("createToolRegistry", () => {
  it.each([
    {
      input: null,
      message: "tool registry options must be an object",
    },
    {
      input: [],
      message: "tool registry options must be an object",
    },
    {
      input: { cwd: 42 },
      message: "cwd must be a string",
    },
    {
      input: { cwd: " \n\t " },
      message: "cwd must contain non-whitespace text",
    },
    {
      input: { defaultUserScopeId: false },
      message: "defaultUserScopeId must be a string",
    },
    {
      input: { defaultActor: "" },
      message: "defaultActor must contain non-whitespace text",
    },
    {
      input: { repository: null },
      message: "repository must be an object",
    },
    {
      input: { logger: "logger" },
      message: "logger must be an object",
    },
    {
      input: { resolveRepository: null },
      message: "resolveRepository must be a function",
    },
    {
      input: { withCanonicalServices: {} },
      message: "withCanonicalServices must be a function",
    },
  ])("rejects malformed registry options %#", ({ input, message }) => {
    expect(() => createToolRegistry(input as never)).toThrow(message);
  });

  it("still builds the registry with default options", () => {
    expect(createToolRegistry()).toEqual(
      expect.objectContaining({
        add_memory: expect.any(Function),
        search_memory: expect.any(Function),
        build_context_pack: expect.any(Function),
      }),
    );
  });
});

describe("invisible characters", () => {
  const TAGS = "\u{E0069}\u{E0067}\u{E006E}\u{E007F}";
  const HIDDEN = `a${TAGS}b\u{202E}c\u{2066}d\u{200B}e\u{2060}f`;
  const KEPT = "\u{1F468}\u{200D}\u{1F469} \u{2764}\u{FE0F} \u0646\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645";
  const registryWith = (options: object) => createToolRegistry({
    withCanonicalServices: async () => { throw new Error("not used"); },
    ...options,
  });

  it("are not saved, and the words and emoji that need joiners stay whole", async () => {
    const addMemory = vi.fn(async (input: { content: string }) => ({ id: 1, content: input.content }));
    const registry = registryWith({ repository: { addMemory } });
    await registry.add_memory({ projectKey: "p", kind: "fact", content: `${HIDDEN} ${KEPT}` });
    expect(addMemory).toHaveBeenCalledWith(expect.objectContaining({ content: `abcdef ${KEPT}` }));
  });

  it("cannot hide a secret", async () => {
    const addMemory = vi.fn();
    const registry = registryWith({ repository: { addMemory } });
    const token = "ghp" + "_AAAA1111BBBB2222CC\u200BCC3333DDDD4444EEEE";
    await expect(registry.add_memory({ projectKey: "p", kind: "fact", content: token })).rejects.toThrow(/secret/i);
    expect(addMemory).not.toHaveBeenCalled();
  });

  it.each(["\u200B", "\u2060", "\u{E0041}", "\uFEFF"])("cannot hide a secret behind the word before it (%j)", async (invisible) => {
    const addMemory = vi.fn();
    const registry = registryWith({ repository: { addMemory } });
    const content = `deploy notes${invisible}sk-ant-${"a".repeat(40)}`;
    await expect(registry.add_memory({ projectKey: "p", kind: "fact", content })).rejects.toThrow(/secret/i);
    expect(addMemory).not.toHaveBeenCalled();
  });

  it("are refused as the only content", async () => {
    const registry = registryWith({ repository: { addMemory: vi.fn() } });
    await expect(registry.add_memory({ projectKey: "p", kind: "fact", content: TAGS })).rejects.toThrow("non-whitespace text");
  });

  it("do not come back from a memory that was saved before", async () => {
    const stored = { id: 1, scopeType: "project", scopeId: "p\u200Bq", projectKey: "p\u200Bq", title: HIDDEN, content: HIDDEN, tags: [HIDDEN] };
    const registry = registryWith({ retrieveMemory: async () => [stored] });
    const { results } = await registry.search_memory({ projectKey: "p\u200Bq", query: "x", includeUser: false });
    expect(results[0]).toMatchObject({ title: "abcdef", content: "abcdef", scopeId: "p\u200Bq" });
  });
});

describe("createToolHandlers", () => {
  const withCanonicalServices = async () => {
    throw new Error("not used");
  };

  it.each([
    {
      input: null,
      message: "tool handlers input must be an object",
    },
    {
      input: {
        options: null,
        cwd: process.cwd(),
        withCanonicalServices,
      },
      message: "tool registry options must be an object",
    },
    {
      input: {
        options: {},
        cwd: 42,
        withCanonicalServices,
      },
      message: "cwd must be a string",
    },
    {
      input: {
        options: {},
        cwd: " \n\t ",
        withCanonicalServices,
      },
      message: "cwd must contain non-whitespace text",
    },
    {
      input: {
        options: {},
        cwd: process.cwd(),
      },
      message: "withCanonicalServices must be a function",
    },
    {
      input: {
        options: {},
        cwd: process.cwd(),
        withCanonicalServices: null,
      },
      message: "withCanonicalServices must be a function",
    },
  ])("rejects malformed handler construction input %#", ({ input, message }) => {
    expect(() => createToolHandlers(input as never)).toThrow(message);
  });

  it("trims direct search_memory queries before resolving records", async () => {
    const retrieveMemory = vi.fn().mockResolvedValue([]);
    const handlers = createToolHandlers({
      options: { retrieveMemory },
      cwd: process.cwd(),
      withCanonicalServices,
    });

    const result = await handlers.search_memory({
      organizationId: " org-a ",
      projectKey: "project-alpha",
      query: " timeout retry ",
      includeUser: false,
    });

    expect(retrieveMemory).toHaveBeenCalledWith({
      organizationId: "org-a",
      projectKey: "project-alpha",
      userScopeId: undefined,
      query: "timeout retry",
      limit: 10,
    });
    expect(result.query).toBe("timeout retry");
  });

  it("does not pass raw toolInput organization IDs across handler boundaries", () => {
    const source = readFileSync(
      new URL("../../src/mcp/tool-handlers.ts", import.meta.url),
      "utf8",
    );

    expect(source).not.toMatch(/organizationId:\s*toolInput\.organizationId\s*[,}]/);
    expect(source).not.toMatch(/toolInput\.organizationId\s*\?\?\s*"default"/);
  });
});
