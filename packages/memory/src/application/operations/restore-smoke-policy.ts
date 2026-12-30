

export const DEFAULT_QDRANT_COLLECTION_NAME = "memory_chunks_v1";
export const DEFAULT_RESTORE_APP_PORT = "18787";

export type BackupManifest = {
  createdAt: string;
  vectorBackend?: "qdrant" | "pgvector";
  productVersion?: string;
  schemaVersion?: number;
  postgres: {
    fileName: string;
    sha256: string;
    rowCounts?: Record<string, number>;
  };
  qdrant?: {
    fileName: string;
    sha256: string;
    metadataFileName?: string;
    collectionName?: string;
    points?: { before: number; after: number };
  };
  encryption?: unknown;
};

export type RestoredContents = {
  rowCounts: Record<string, number>;
  schemaVersion?: number;
  points?: number;
};

export type RunRestoreSmokeInput = {
  startEnvironment: () => Promise<void>;
  restorePostgres: () => Promise<void>;
  restoreQdrant?: () => Promise<void>;
  checkContents?: () => Promise<void>;
  startApp: () => Promise<void>;
  callSearch: () => Promise<unknown[]>;
  callPack: () => Promise<{ ok: boolean; packMarkdown?: string; selectedMemoryIds?: string[] }>;
  expectedContent?: string;
  stopEnvironment: () => Promise<void>;
};

export type RestoreSmokeToolInput = {
  projectKey: string;
  userScopeId?: string;
  organizationId?: string;
};

export function buildRestoreSmokeToolInput(input: RestoreSmokeToolInput) {
  const projectKey = requireRestoreSmokeText(input.projectKey, "projectKey");
  const userScopeId = optionalRestoreSmokeText(input.userScopeId, "userScopeId");
  const organizationId = optionalRestoreSmokeText(
    input.organizationId,
    "organizationId",
  );

  return {
    projectKey,
    ...(userScopeId !== undefined ? { userScopeId } : {}),
    ...(organizationId !== undefined ? { organizationId } : {}),
  };
}

export function resolveRestoreAppPort(
  env: Record<string, string | undefined>,
): string {
  const raw = env.RESTORE_APP_PORT ?? DEFAULT_RESTORE_APP_PORT;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid RESTORE_APP_PORT: ${raw}`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65_535) {
    throw new Error(`Invalid RESTORE_APP_PORT: ${raw}`);
  }
  return raw;
}

export function resolveRestoreSmokeTextEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: string,
): string {
  const value = env[name];
  if (value === undefined) {
    return fallback;
  }
  return requireRestoreSmokeText(value, name);
}

export function resolveOptionalRestoreSmokeTextEnv(
  env: Record<string, string | undefined>,
  name: string,
): string | undefined {
  return optionalTrimmedRestoreSmokeText(env[name], name);
}

export function requireRestoreSmokeText(value: string, name: string): string {
  if (value.trim().length === 0) {
    throw new Error(`${name} must contain non-whitespace text`);
  }
  return value;
}

export function optionalRestoreSmokeText(
  value: string | undefined,
  name: string,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return requireRestoreSmokeText(value, name);
}

export function resolveQdrantCollectionName(
  manifest: BackupManifest,
  env: Record<string, string | undefined>,
): string {
  const manifestCollection = optionalTrimmedRestoreSmokeText(
    manifest.qdrant?.collectionName,
    "manifest qdrant.collectionName",
  );
  if (manifestCollection !== undefined) {
    return manifestCollection;
  }

  const envCollection = optionalTrimmedRestoreSmokeText(
    env.QDRANT_COLLECTION_NAME,
    "QDRANT_COLLECTION_NAME",
  );
  return envCollection ?? DEFAULT_QDRANT_COLLECTION_NAME;
}

export function optionalTrimmedRestoreSmokeText(
  value: string | undefined,
  name: string,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${name} must contain non-whitespace text`);
  }
  return trimmed;
}

export function parseRestoreBackupManifest(raw: string): BackupManifest {
  const parsed = JSON.parse(raw) as Partial<BackupManifest> | null;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("backup manifest must be a JSON object");
  }

  const vectorBackend = optionalManifestVectorBackend(parsed.vectorBackend);
  const createdAt = requireManifestText(parsed.createdAt, "createdAt");
  const postgres = {
    fileName: requireManifestText(
      parsed.postgres?.fileName,
      "postgres.fileName",
    ),
    sha256: requireManifestText(parsed.postgres?.sha256, "postgres.sha256"),
    ...(parsed.postgres?.rowCounts !== undefined
      ? { rowCounts: requireRowCounts(parsed.postgres.rowCounts) }
      : {}),
  };

  let qdrant: BackupManifest["qdrant"];
  if (parsed.qdrant !== undefined || vectorBackend !== "pgvector") {
    const metadataFileName = optionalManifestText(
      parsed.qdrant?.metadataFileName,
      "qdrant.metadataFileName",
    );
    const collectionName = optionalManifestText(
      parsed.qdrant?.collectionName,
      "qdrant.collectionName",
    );

    qdrant = {
      fileName: requireManifestText(
        parsed.qdrant?.fileName,
        "qdrant.fileName",
      ),
      sha256: requireManifestText(parsed.qdrant?.sha256, "qdrant.sha256"),
      ...(metadataFileName !== undefined ? { metadataFileName } : {}),
      ...(collectionName !== undefined ? { collectionName } : {}),
      ...(parsed.qdrant?.points !== undefined
        ? {
            points: {
              before: requireManifestCount(parsed.qdrant.points?.before, "qdrant.points.before"),
              after: requireManifestCount(parsed.qdrant.points?.after, "qdrant.points.after"),
            },
          }
        : {}),
    };
  }

  return {
    ...parsed,
    ...(vectorBackend !== undefined ? { vectorBackend } : {}),
    createdAt,
    postgres,
    ...(qdrant !== undefined ? { qdrant } : {}),
  };
}

export function optionalManifestVectorBackend(
  value: unknown,
): BackupManifest["vectorBackend"] {
  if (value === undefined) {
    return undefined;
  }
  if (value === "qdrant" || value === "pgvector") {
    return value;
  }
  throw new Error("backup manifest vectorBackend must be qdrant or pgvector");
}

export function requireManifestText(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`backup manifest ${name} must contain non-whitespace text`);
  }
  return value;
}

export function optionalManifestText(
  value: unknown,
  name: string,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return requireManifestText(value, name);
}

function requireManifestCount(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`backup manifest ${name} must be a whole number`);
  }
  return value;
}

// The names go into SQL as they are, so only what pg_dump writes for a table is accepted.
const TABLE_NAME = /^(?:[a-z_][a-z0-9_$]*|"(?:[^"]|"")+")\.(?:[a-z_][a-z0-9_$]*|"(?:[^"]|"")+")$/;

function requireRowCounts(value: unknown): Record<string, number> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("backup manifest postgres.rowCounts must be an object");
  }
  for (const [table, count] of Object.entries(value)) {
    if (!TABLE_NAME.test(table)) {
      throw new Error("backup manifest postgres.rowCounts has an invalid table name");
    }
    requireManifestCount(count, `postgres.rowCounts ${table}`);
  }
  return value as Record<string, number>;
}

// Returns one line per check for the operator, and throws when the restored data is not what was backed up.
export function compareRestoredContents(
  manifest: BackupManifest,
  restored: RestoredContents,
): string[] {
  const expected = manifest.postgres.rowCounts;
  if (expected === undefined) {
    return ["not compared: this backup is from an older version and its manifest has no row counts"];
  }

  const problems = Object.entries(expected)
    .filter(([table, count]) => restored.rowCounts[table] !== count)
    .map(([table, count]) => `${table} has ${restored.rowCounts[table] ?? "no"} rows, not ${count}`);
  if (restored.schemaVersion !== manifest.schemaVersion) {
    problems.push(`the schema number is ${restored.schemaVersion ?? "missing"}, not ${manifest.schemaVersion ?? "missing"}`);
  }
  const points = manifest.qdrant?.points;
  if (points !== undefined) {
    const least = Math.min(points.before, points.after);
    const most = Math.max(points.before, points.after);
    if (restored.points === undefined || restored.points < least || restored.points > most) {
      problems.push(`Qdrant has ${restored.points ?? "no"} vectors, not ${least === most ? least : `${least} to ${most}`}`);
    }
  }
  if (problems.length > 0) {
    throw new Error(`the restored data differs from the backup manifest: ${problems.join("; ")}`);
  }

  const rows = Object.values(expected).reduce((sum, count) => sum + count, 0);
  return [
    `schema number: ${manifest.schemaVersion ?? "none"}`,
    `rows: ${rows} in ${Object.keys(expected).length} tables, all as in the manifest`,
    ...(points !== undefined ? [`vectors: ${restored.points}, as in the manifest`] : []),
  ];
}

export async function runRestoreSmoke(input: RunRestoreSmokeInput) {
  try {
    await input.startEnvironment();
    await input.restorePostgres();
    if (input.restoreQdrant) {
      await input.restoreQdrant();
    }
    // Before the app starts, because it may migrate and write.
    await input.checkContents?.();
    await input.startApp();

    const searchResults = await input.callSearch();

    if (searchResults.length === 0) {
      throw new Error("restore smoke search returned no results");
    }

    const packResult = await input.callPack();

    if (input.expectedContent !== undefined) {
      const recovered = searchResults.find((result) => typeof result === "object" && result !== null && "content" in result && result.content === input.expectedContent);
      if (typeof recovered !== "object" || recovered === null ||
          !("id" in recovered) || typeof recovered.id !== "number" || !Number.isSafeInteger(recovered.id) || recovered.id <= 0 ||
          !("scopeType" in recovered) || (recovered.scopeType !== "project" && recovered.scopeType !== "user") ||
          !("scopeId" in recovered) || typeof recovered.scopeId !== "string" || !recovered.scopeId.trim()) {
        throw new Error("restore smoke search did not recover the expected content");
      }
      const contextMemoryId = `${recovered.scopeType}:${recovered.scopeId}:${recovered.id}`;
      if (!packResult.selectedMemoryIds?.includes(contextMemoryId) || !packResult.packMarkdown?.includes(input.expectedContent)) {
        throw new Error("restore smoke context pack did not recover the expected content");
      }
    }

    if (!packResult.ok) {
      throw new Error("restore smoke context pack failed");
    }
  } finally {
    await input.stopEnvironment();
  }
}

export function readRestoreSmokeToolResult(result: Record<string, unknown>): Record<string, unknown> {
  const content = result.structuredContent;
  if (result.isError || typeof content !== "object" || content === null || Array.isArray(content) || !("ok" in content) || content.ok !== true) {
    throw new Error("restore smoke MCP tool call failed");
  }
  // The server then answers from the text alone, so the restored vectors were not used.
  if ("vectorSearchUnavailable" in content && content.vectorSearchUnavailable) {
    throw new Error("the restored server cannot search the vectors; its log says why (search.vector_failed)");
  }
  return content as Record<string, unknown>;
}