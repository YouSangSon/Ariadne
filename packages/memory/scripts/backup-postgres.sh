#!/usr/bin/env sh
set -eu
umask 077

timestamp="${BACKUP_TIMESTAMP:-$(date -u +%Y%m%d-%H%M)}"
created_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

if [ -z "$(printf '%s' "${BACKUP_DIR:-}" | tr -d '[:space:]')" ]; then
  echo "BACKUP_DIR is required" >&2
  exit 1
fi

if [ -z "$(printf '%s' "${DATABASE_URL:-}" | tr -d '[:space:]')" ]; then
  echo "DATABASE_URL is required" >&2
  exit 1
fi

if [ "${BACKUP_ENCRYPTION_KEY_FILE+x}" = "x" ]; then
  if [ -z "$(printf '%s' "${BACKUP_ENCRYPTION_KEY_FILE}" | tr -d '[:space:]')" ]; then
    echo "BACKUP_ENCRYPTION_KEY_FILE must contain non-whitespace text" >&2
    exit 1
  fi
fi

if [ "${BACKUP_TARGET_HOST+x}" = "x" ]; then
  if [ -n "${BACKUP_TARGET_HOST}" ] && [ -z "$(printf '%s' "${BACKUP_TARGET_HOST}" | tr -d '[:space:]')" ]; then
    echo "BACKUP_TARGET_HOST must contain non-whitespace text" >&2
    exit 1
  fi
fi

artifact="${BACKUP_DIR}/postgres-${timestamp}.sql.gz"
checksum="${artifact}.sha256"
manifest="${BACKUP_DIR}/manifest-${timestamp}.json"

mkdir -p "${BACKUP_DIR}"
partial="${artifact}.partial"
dumped="${artifact}.dumped"
trap 'rm -f "${partial}" "${dumped}"' EXIT
trap 'exit 130' HUP INT TERM
rm -f "${partial}" "${dumped}"

# Every local user can read the arguments of a running command, but not its environment.
password="$(node -e '
  const [, encoded = ""] = /^[^:]+:\/\/[^:@/?#]*:([^@/]*)@/.exec(process.env.DATABASE_URL) ?? [];
  process.stdout.write(decodeURIComponent(encoded));
')"
if [ -n "${password}" ]; then
  export PGPASSWORD="${password}"
fi
database="$(printf '%s' "${DATABASE_URL}" | sed -E 's|^([^:]+://[^:@/?#]*):[^@/]*@|\1@|')"

# sh has no pipefail: only a dump that finished leaves the marker.
# Without owners and rights: a user that the new server does not have would stop the whole restore.
{ pg_dump --no-owner --no-privileges "${database}" && : > "${dumped}"; } | gzip > "${partial}"
if [ ! -e "${dumped}" ]; then
  echo "pg_dump failed; no backup was written" >&2
  exit 1
fi
mv "${partial}" "${artifact}"

if command -v sha256sum >/dev/null 2>&1; then
  sha256sum "${artifact}" > "${checksum}"
else
  shasum -a 256 "${artifact}" > "${checksum}"
fi

postgres_sha="$(awk '{print $1}' "${checksum}")"

MANIFEST_PATH="${manifest}" \
BACKUP_CREATED_AT="${created_at}" \
POSTGRES_FILE_NAME="$(basename "${artifact}")" \
POSTGRES_SHA256="${postgres_sha}" \
POSTGRES_ARTIFACT="${artifact}" \
PACKAGE_JSON="$(dirname "$0")/../package.json" \
PRODUCT_COMMIT="$(git -c safe.directory='*' -C "$(dirname "$0")" rev-parse HEAD 2>/dev/null || true)" \
node <<'NODE'
const fs = require("node:fs");
const zlib = require("node:zlib");

const manifestPath = process.env.MANIFEST_PATH;
const createdAt = process.env.BACKUP_CREATED_AT;
const postgresFileName = process.env.POSTGRES_FILE_NAME;
const postgresSha256 = process.env.POSTGRES_SHA256;

// Reads the numbers from the dump itself, so they describe exactly what a restore must bring back.
async function readDump(path) {
  const rowCounts = {};
  let schemaVersion;
  let table;
  let columns = [];
  let rest = "";
  // latin1 keeps every byte, and COPY data never contains a raw line break.
  for await (const chunk of fs.createReadStream(path).pipe(zlib.createGunzip()).setEncoding("latin1")) {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop();
    for (const line of lines) {
      if (table === undefined) {
        const copy = /^COPY (.+?) \((.*)\) FROM stdin;$/.exec(line);
        if (copy) {
          table = copy[1];
          columns = copy[2].split(", ");
          rowCounts[table] = 0;
        }
      } else if (line === "\\.") {
        table = undefined;
      } else {
        rowCounts[table] += 1;
        if (table === "public.applied_schema") schemaVersion = Number(line.split("\t")[columns.indexOf("version")]);
      }
    }
  }
  return { rowCounts, schemaVersion: Number.isInteger(schemaVersion) ? schemaVersion : undefined };
}

async function main() {
  const manifest = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, "utf8"))
    : {};
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("backup manifest must be a JSON object");
  }

  const { rowCounts, schemaVersion } = await readDump(process.env.POSTGRES_ARTIFACT);
  if (!Object.keys(rowCounts).some((table) => table.endsWith(".memory_records"))) {
    throw new Error("the dump has no memory_records table; does DATABASE_URL name the right database?");
  }
  manifest.createdAt ??= createdAt;
  manifest.productVersion = JSON.parse(fs.readFileSync(process.env.PACKAGE_JSON, "utf8")).version;
  manifest.productCommit = process.env.PRODUCT_COMMIT || undefined;
  manifest.schemaVersion = schemaVersion;
  manifest.postgres = {
    fileName: postgresFileName,
    sha256: postgresSha256,
    rowCounts,
  };

  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
NODE

if [ -n "${BACKUP_TARGET_HOST:-}" ] && [ -z "${BACKUP_ENCRYPTION_KEY_FILE:-}" ]; then
  if [ "${BACKUP_TARGET_DIR+x}" = "x" ]; then
    if [ -z "$(printf '%s' "${BACKUP_TARGET_DIR}" | tr -d '[:space:]')" ]; then
      echo "BACKUP_TARGET_DIR must contain non-whitespace text" >&2
      exit 1
    fi
    remote_dir="${BACKUP_TARGET_DIR}"
  else
    remote_dir="${BACKUP_DIR}"
  fi
  ssh "${BACKUP_TARGET_HOST}" "mkdir -p \"${remote_dir}\""
  scp "${artifact}" "${checksum}" "${manifest}" \
    "${BACKUP_TARGET_HOST}:${remote_dir}/"
fi
