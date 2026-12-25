import type {
  CreateToolRegistryOptions,
  MaybePromise,
  WithCanonicalServices,
} from "../contracts/tools.js";
import type { CanonicalMemoryRepository, MemoryRepository } from "../ports/memory-repositories.js";

export function createRepositoryAccess(input: {
  options: CreateToolRegistryOptions;
  withCanonicalServices: WithCanonicalServices;
}) {
  const { options, withCanonicalServices } = input;

  return {
    async withRepositories<T>(
      repositoryInput: {
        projectKey?: string;
        includeUser?: boolean;
      },
      callback: (repositories: {
        projectRepository?: MemoryRepository;
        userRepository?: MemoryRepository;
      }) => MaybePromise<T>,
    ): Promise<T> {
      if (options.projectRepository || options.userRepository) {
        return await callback({
          projectRepository: options.projectRepository,
          userRepository:
            repositoryInput.includeUser === false
              ? undefined
              : options.userRepository,
        });
      }

      if (options.resolveRepository && repositoryInput.projectKey) {
        const resolved = options.resolveRepository(repositoryInput.projectKey);

        return await callback({
          projectRepository: resolved,
        });
      }

      if (options.repository) {
        return await callback({
          projectRepository: options.repository,
        });
      }

      throw new Error("repository fallback not configured");
    },

    async withCanonicalRepository<T>(
      callback: (repository: CanonicalMemoryRepository) => Promise<T>,
    ): Promise<T> {
      return withCanonicalServices((services) => callback(services.repository));
    },
  };
}
