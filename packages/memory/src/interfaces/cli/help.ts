export const CLI_HELP = `Usage: node dist/src/cli.js <command> [options]
Settings such as DATABASE_URL come from environment variables.

Memories
  init --project key [--task text] [--out-dir path] [--force] [scope]
      Write the MCP configuration for a project
  pack --project key --task text [--max-output-bytes n] [scope]
      Print the memories that fit a task
  remember --project key --kind kind (--content text | --content-file path) [scope]
      Save a memory
  [scope] is [--user id] [--organization-id id]

Operator commands
  reindex --project key [scope]
      Build the vectors of one project again
  reindex --all
      Build the vectors of every organization, project and user again
  index-check (--organization-id id | --all) [--repair]
      Compare the vectors with the database; exit 1 when they differ. --repair fixes them
  queue (--organization-id id | --all) [--requeue]
      List failed index jobs; --requeue makes them due now with all attempts
  retention --older-than <N>d (--organization-id id | --all) [--only kind] [--apply]
      Count audit-rows, context-packs, archived-copies and closed goal-runs older than N days; --apply deletes them
  export --organization-id id [--user id]
      Write the stored data of an organization or a person to stdout, one JSON object per line
  erase --organization-id id (--memory id | --project key | --user id | --all) [--apply]
      Show what would be removed for good; --apply removes it
  backup-verify, restore-smoke
      Only check the arguments here. Run npm run backup:verify and npm run restore:smoke

Exit codes: 0 done, 1 failed or a difference was found, 2 wrong usage`;
