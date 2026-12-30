import type { ErasureTarget } from "../../application/ports/memory-erasure.js";
import { RETENTION_KINDS, type RetentionKind } from "../../application/ports/operator-maintenance.js";

/** `archivedCopies` is `archived-copies` on the command line. */
const RETENTION_NAMES = new Map(RETENTION_KINDS.map((kind) => [kind.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`), kind]));

export type ParsedCliArgs =
  | { command: "help" }
  | { command: "reindex-all" }
  // Without an organization these three cover all of them, which --all has to ask for.
  | { command: "index-check"; organizationId?: string; repair: boolean }
  | { command: "queue"; organizationId?: string; requeue: boolean }
  | { command: "retention"; organizationId?: string; olderThanDays: number; apply: boolean; only?: RetentionKind }
  | { command: "export"; organizationId: string; userScopeId?: string }
  | {
      command: "pack";
      projectKey: string;
      userScopeId?: string;
      organizationId?: string;
      task: string;
      maxOutputBytes?: number;
    }
  | {
      command: "reindex";
      projectKey: string;
      userScopeId?: string;
      organizationId?: string;
    }
  | {
      command: "remember";
      projectKey: string;
      userScopeId?: string;
      organizationId?: string;
      kind: string;
      content?: string;
      contentFile?: string;
    }
  | {
      command: "init";
      projectKey: string;
      userScopeId?: string;
      organizationId?: string;
      task?: string;
      outDir?: string;
      force: boolean;
    }
  | {
      command: "erase";
      organizationId: string;
      target: ErasureTarget;
      apply: boolean;
    }
  | {
      command: "backup-verify";
    }
  | {
      command: "restore-smoke";
    };

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  assertStringArray(argv, "argv");
  const [command, ...rest] = argv;

  // After --content, a flag is the text to save.
  if (argv.some((token, index) => (token === "--help" || token === "-h") && argv[index - 1] !== "--content")) {
    return { command: "help" };
  }

  if (command === "backup-verify" || command === "restore-smoke") {
    if (rest.length > 0) {
      throw new Error(`Unsupported argument: ${rest[0]}`);
    }

    return { command };
  }

  if (command === "init") {
    return parseInitArgs(rest);
  }

  if (command === "remember") {
    return parseRememberArgs(rest);
  }

  if (command === "erase") {
    return parseEraseArgs(rest);
  }

  if (command === "index-check") {
    const { organizationId, switches } = parseOrganizationArgs(rest, ["--repair"]);
    return { command, organizationId, repair: switches.has("--repair") };
  }

  if (command === "queue") {
    const { organizationId, switches } = parseOrganizationArgs(rest, ["--requeue"]);
    return { command, organizationId, requeue: switches.has("--requeue") };
  }

  if (command === "retention") {
    const { organizationId, switches, values } = parseOrganizationArgs(rest, ["--apply"], ["--older-than", "--only"]);
    const period = values.get("--older-than");
    // No default: how long to keep data is the decision of the operator.
    if (!period) throw new Error("Missing required --older-than argument");
    const days = /^([1-9]\d{0,4})d$/.exec(period)?.[1];
    if (!days) throw new Error("--older-than must be a number of days, such as 180d");
    const name = values.get("--only");
    const only = name === undefined ? undefined : RETENTION_NAMES.get(name);
    if (name !== undefined && !only) throw new Error("--only must be audit-rows, context-packs, archived-copies or goal-runs");
    return { command, organizationId, olderThanDays: Number(days), apply: switches.has("--apply"), ...(only && { only }) };
  }

  if (command === "export") {
    const { organizationId, values } = parseOrganizationArgs(rest, [], ["--user"]);
    if (!organizationId) throw new Error("export needs --organization-id; it has no --all");
    return { command, organizationId, userScopeId: values.get("--user") };
  }

  if (command === "reindex" && rest.includes("--all")) {
    if (rest.length > 1) throw new Error("reindex --all takes no other arguments");
    return { command: "reindex-all" };
  }

  if (command !== "pack" && command !== "reindex") {
    throw new Error(`Unsupported command: ${command ?? "(missing)"}`);
  }

  let projectKey: string | undefined;
  let userScopeId: string | undefined;
  let task: string | undefined;
  let organizationId: string | undefined;
  let maxOutputBytes: number | undefined;

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    const value = rest[index + 1];

    if (token === "--project") {
      projectKey = requireNonBlankFlagValue(token, value);
      index += 1;
      continue;
    }

    if (token === "--max-output-bytes" && command === "pack") {
      const raw = requireNonBlankFlagValue(token, value);
      maxOutputBytes = /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0) {
        throw new Error("--max-output-bytes must be a positive safe integer");
      }
      index += 1;
      continue;
    }

    if (token === "--task") {
      task = requireNonBlankFlagValue(token, value);
      index += 1;
      continue;
    }

    if (token === "--user") {
      userScopeId = requireNonBlankFlagValue(token, value);
      index += 1;
      continue;
    }

    if (token === "--organization-id") {
      organizationId = requireNonBlankFlagValue(token, value);
      index += 1;
      continue;
    }

    throw new Error(`Unsupported argument: ${token}`);
  }

  if (!projectKey) {
    throw new Error("Missing required --project argument");
  }

  if (command === "pack" && !task) {
    throw new Error("Missing required --task argument");
  }

  if (command === "reindex") {
    return {
      command,
      projectKey,
      userScopeId,
      organizationId,
    };
  }

  return {
    command: "pack",
    projectKey,
    userScopeId,
    organizationId,
    task: task!,
    ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
  };
}

function assertStringArray(
  value: unknown,
  fieldName: string,
): asserts value is string[] {
  if (!Array.isArray(value)) {
    throw new Error(`${fieldName} must be an array`);
  }

  for (const [index, entry] of value.entries()) {
    if (typeof entry !== "string") {
      throw new Error(`${fieldName}[${index}] must be a string`);
    }
  }
}

function parseRememberArgs(rest: string[]): ParsedCliArgs {
  let projectKey: string | undefined;
  let userScopeId: string | undefined;
  let organizationId: string | undefined;
  let kind: string | undefined;
  let content: string | undefined;
  let contentFile: string | undefined;

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    const value = rest[index + 1];

    if (token === "--project") {
      projectKey = requireNonBlankFlagValue(token, value);
      index += 1;
      continue;
    }

    if (token === "--user") {
      userScopeId = requireNonBlankFlagValue(token, value);
      index += 1;
      continue;
    }

    if (token === "--organization-id") {
      organizationId = requireNonBlankFlagValue(token, value);
      index += 1;
      continue;
    }

    if (token === "--kind") {
      kind = requireNonBlankFlagValue(token, value);
      index += 1;
      continue;
    }

    if (token === "--content") {
      content = requireNonBlankFlagValue(token, value, {
        allowLeadingDash: true,
      });
      index += 1;
      continue;
    }

    if (token === "--content-file") {
      contentFile = requireNonBlankFlagValue(token, value);
      index += 1;
      continue;
    }

    throw new Error(`Unsupported argument: ${token}`);
  }

  if (!projectKey) {
    throw new Error("Missing required --project argument");
  }
  if (!kind) {
    throw new Error("Missing required --kind argument");
  }
  if (!content && !contentFile) {
    throw new Error("Missing required --content or --content-file argument");
  }
  if (content && contentFile) {
    throw new Error("Use either --content or --content-file, not both");
  }

  return {
    command: "remember",
    projectKey,
    userScopeId,
    organizationId,
    kind,
    content,
    contentFile,
  };
}

function parseInitArgs(rest: string[]): ParsedCliArgs {
  let projectKey: string | undefined;
  let userScopeId: string | undefined;
  let organizationId: string | undefined;
  let task: string | undefined;
  let outDir: string | undefined;
  let force = false;

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    const value = rest[index + 1];

    if (token === "--project") {
      projectKey = requireNonBlankFlagValue(token, value);
      index += 1;
      continue;
    }

    if (token === "--user") {
      userScopeId = requireNonBlankFlagValue(token, value);
      index += 1;
      continue;
    }

    if (token === "--organization-id") {
      organizationId = requireNonBlankFlagValue(token, value);
      index += 1;
      continue;
    }

    if (token === "--task") {
      task = requireNonBlankFlagValue(token, value);
      index += 1;
      continue;
    }

    if (token === "--out-dir") {
      outDir = requireNonBlankFlagValue(token, value);
      index += 1;
      continue;
    }

    if (token === "--force") {
      force = true;
      continue;
    }

    throw new Error(`Unsupported argument: ${token}`);
  }

  if (!projectKey) {
    throw new Error("Missing required --project argument");
  }

  return {
    command: "init",
    projectKey,
    userScopeId,
    organizationId,
    task,
    outDir,
    force,
  };
}

function parseEraseArgs(rest: string[]): ParsedCliArgs {
  let organizationId: string | undefined;
  let apply = false;
  const targets: ErasureTarget[] = [];

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!;
    if (token === "--apply") {
      apply = true;
      continue;
    }
    if (token === "--all") {
      targets.push("organization");
      continue;
    }
    if (!["--organization-id", "--memory", "--project", "--user"].includes(token)) {
      throw new Error(`Unsupported argument: ${token}`);
    }
    const value = requireNonBlankFlagValue(token, rest[index + 1]).trim();
    index += 1;
    if (token === "--organization-id") {
      organizationId = value;
    } else if (token === "--memory") {
      const memoryId = /^[1-9]\d*$/.test(value) ? Number(value) : NaN;
      if (!Number.isSafeInteger(memoryId)) throw new Error("--memory must be a memory ID");
      targets.push({ memoryId });
    } else {
      targets.push({ scopeType: token === "--user" ? "user" : "project", scopeId: value });
    }
  }

  // No default: erasing from the wrong organization cannot be undone.
  if (!organizationId) {
    throw new Error("Missing required --organization-id argument");
  }
  const [target, ...others] = targets;
  if (!target || others.length > 0) {
    throw new Error("Name exactly one of --memory, --project, --user or --all");
  }
  return { command: "erase", organizationId, target, apply };
}

function parseOrganizationArgs(rest: string[], switchFlags: string[], valueFlags: string[] = []) {
  const switches = new Set<string>();
  const values = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!;
    if (token === "--all" || switchFlags.includes(token)) {
      switches.add(token);
    } else if (token === "--organization-id" || valueFlags.includes(token)) {
      if (values.has(token)) throw new Error(`${token} is given twice`);
      values.set(token, requireNonBlankFlagValue(token, rest[index + 1]).trim());
      index += 1;
    } else {
      throw new Error(`Unsupported argument: ${token}`);
    }
  }
  const organizationId = values.get("--organization-id");
  if ((organizationId !== undefined) === switches.has("--all")) {
    throw new Error("Name exactly one of --organization-id or --all");
  }
  return { organizationId, switches, values };
}

function requireFlagValue(
  flag: string,
  value: string | undefined,
  options: { allowLeadingDash?: boolean } = {},
): string {
  if (!value || (!options.allowLeadingDash && value.startsWith("--"))) {
    throw new Error(`Missing value for ${flag}`);
  }

  return value;
}

function requireNonBlankFlagValue(
  flag: string,
  value: string | undefined,
  options: { allowLeadingDash?: boolean } = {},
): string {
  const resolved = requireFlagValue(flag, value, options);
  if (resolved.trim().length === 0) {
    throw new Error(`${flag} must contain non-whitespace text`);
  }
  return resolved;
}
