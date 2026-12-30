#!/usr/bin/env sh
set -eu
umask 077

timestamp="${BACKUP_TIMESTAMP:-$(date -u +%Y%m%d-%H%M)}"
created_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

if [ -z "$(printf '%s' "${BACKUP_DIR:-}" | tr -d '[:space:]')" ]; then
  echo "BACKUP_DIR is required" >&2
  exit 1
fi

if [ -z "$(printf '%s' "${QDRANT_URL:-}" | tr -d '[:space:]')" ]; then
  echo "QDRANT_URL is required" >&2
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

if [ "${QDRANT_COLLECTION_NAME+x}" = "x" ]; then
  if [ -z "$(printf '%s' "${QDRANT_COLLECTION_NAME}" | tr -d '[:space:]')" ]; then
    echo "QDRANT_COLLECTION_NAME must contain non-whitespace text" >&2
    exit 1
  fi
  collection="${QDRANT_COLLECTION_NAME}"
else
  collection="memory_chunks_v1"
fi
metadata_file="${BACKUP_DIR}/qdrant-${collection}-${timestamp}.json"
artifact_file="${BACKUP_DIR}/qdrant-${timestamp}.snapshot"
checksum_file="${artifact_file}.sha256"
manifest_file="${BACKUP_DIR}/manifest-${timestamp}.json"

mkdir -p "${BACKUP_DIR}"

extract_snapshot_name() {
  node -e '
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { input += chunk; });
    process.stdin.on("end", () => {
      const parsed = JSON.parse(input);
      const name = parsed?.result?.name ?? parsed?.name;
      if (typeof name !== "string" || name.trim() === "") {
        process.stderr.write("Snapshot name missing in Qdrant response\n");
        process.exit(1);
      }
      process.stdout.write(name);
    });
  '
}

# Prints one field of a JSON answer, or nothing when it is absent.
json_field() {
  node -e '
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { input += chunk; });
    process.stdin.on("end", () => {
      const value = process.argv[1].split(".").reduce((part, key) => part?.[key], JSON.parse(input));
      process.stdout.write(String(value ?? ""));
    });
  ' "$1"
}

# usage: qdrant <seconds> <path> [curl option...]
qdrant() {
  limit="$1"
  address="${QDRANT_URL}$2"
  shift 2
  # The key goes through a pipe: every local user can read the arguments of a running command.
  if [ -n "${QDRANT_API_KEY:-}" ]; then printf 'api-key: %s\n' "${QDRANT_API_KEY}"; fi |
    curl -fsS -H @- --connect-timeout 10 --max-time "${limit}" "$@" "${address}"
}

count_points() {
  qdrant 300 "/collections/${collection}/points/count" \
    -X POST -H "content-type: application/json" -d '{"exact":true}' | json_field result.count
}

points_before="$(count_points)"
snapshot_response="$(qdrant 3600 "/collections/${collection}/snapshots" -X POST)"
snapshot_name="$(printf '%s' "${snapshot_response}" | extract_snapshot_name)"

partial="${artifact_file}.partial"
# Qdrant keeps every snapshot in its own storage until someone deletes it.
clean_up() {
  rm -f "${partial}"
  qdrant 60 "/collections/${collection}/snapshots/${snapshot_name}" -X DELETE >/dev/null \
    || echo "warning: the snapshot ${snapshot_name} is still on the Qdrant server; delete it there" >&2
}
trap clean_up EXIT
trap 'exit 130' HUP INT TERM

printf '%s\n' "${snapshot_response}" > "${metadata_file}"
qdrant 3600 "/collections/${collection}/snapshots/${snapshot_name}" --output "${partial}"
points_after="$(count_points)"
server_version="$(qdrant 60 / | json_field version)"

if command -v sha256sum >/dev/null 2>&1; then
  snapshot_sha="$(sha256sum "${partial}")"
else
  snapshot_sha="$(shasum -a 256 "${partial}")"
fi
snapshot_sha="${snapshot_sha%% *}"

qdrant_sha="$(printf '%s' "${snapshot_response}" | json_field result.checksum)"
if [ -z "${qdrant_sha}" ]; then
  echo "warning: Qdrant gave no checksum for the snapshot, so the download was not compared" >&2
elif [ "${qdrant_sha}" != "${snapshot_sha}" ]; then
  echo "the downloaded snapshot does not match the checksum of Qdrant; no snapshot was written" >&2
  exit 1
fi
mv "${partial}" "${artifact_file}"
printf '%s  %s\n' "${snapshot_sha}" "${artifact_file}" > "${checksum_file}"

MANIFEST_PATH="${manifest_file}" \
BACKUP_CREATED_AT="${created_at}" \
QDRANT_FILE_NAME="$(basename "${artifact_file}")" \
QDRANT_SHA256="${snapshot_sha}" \
QDRANT_METADATA_FILE_NAME="$(basename "${metadata_file}")" \
QDRANT_COLLECTION="${collection}" \
QDRANT_SERVER_VERSION="${server_version}" \
POINTS_BEFORE="${points_before}" \
POINTS_AFTER="${points_after}" \
node <<'NODE'
const fs = require("node:fs");

const manifestPath = process.env.MANIFEST_PATH;
const createdAt = process.env.BACKUP_CREATED_AT;
const qdrantFileName = process.env.QDRANT_FILE_NAME;
const qdrantSha256 = process.env.QDRANT_SHA256;
const metadataFileName = process.env.QDRANT_METADATA_FILE_NAME;
const collectionName = process.env.QDRANT_COLLECTION;

const manifest = fs.existsSync(manifestPath)
  ? JSON.parse(fs.readFileSync(manifestPath, "utf8"))
  : {};
if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
  throw new Error("backup manifest must be a JSON object");
}

manifest.createdAt ??= createdAt;
manifest.qdrant = {
  fileName: qdrantFileName,
  sha256: qdrantSha256,
  metadataFileName,
  collectionName,
  serverVersion: process.env.QDRANT_SERVER_VERSION || undefined,
  // Writes go on during the snapshot, so it holds a number of points between these two.
  points: { before: Number(process.env.POINTS_BEFORE), after: Number(process.env.POINTS_AFTER) },
};

fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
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
  scp "${artifact_file}" "${checksum_file}" "${metadata_file}" "${manifest_file}" \
    "${BACKUP_TARGET_HOST}:${remote_dir}/"
fi
