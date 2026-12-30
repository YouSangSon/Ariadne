import type { IngestJob } from "../../domain/model/memory.js";
import type { CanonicalServices, WithCanonicalServices } from "../contracts/tools.js";
import { createPendingIndexJob } from "../indexing/pending-index-job.js";
import type { CanonicalMemoryRepository } from "../ports/memory-repositories.js";

export function withMemoryRecordWrite<T>(
  withServices: WithCanonicalServices,
  organizationId: string,
  recordIds: readonly number[],
  work: (services: CanonicalServices) => Promise<T>,
): Promise<T> {
  return withServices((services) => services.writes
    ? services.writes.record(organizationId, recordIds, (scope) => work({ ...services, ...scope }))
    : work(services));
}

export async function updateWithIndexIntent(
  services: CanonicalServices,
  input: Parameters<CanonicalMemoryRepository["updateMemoryRecord"]>[0],
) {
  let job: IngestJob | undefined;
  let previousArchiveId: number | undefined;
  const memory = services.writes
    ? await services.repository.updateMemoryRecord(input, async (record, archiveId) => {
      previousArchiveId = archiveId;
      job = await createPendingIndexJob(services.ingestJobs, record.id, input.organizationId);
    })
    : await services.repository.updateMemoryRecord(input);
  return { memory, job, previousArchiveId };
}
