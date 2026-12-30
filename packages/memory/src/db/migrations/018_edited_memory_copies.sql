-- 018_edited_memory_copies: an edit keeps the text that it replaces, so that a wrong edit can be undone.
-- Such a copy belongs to no compaction run.

-- Every build runs this file again. Without the check, each upgrade would lock the table and read all of it.
DO $edited$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'memory_archive'::regclass
      AND conname = 'memory_archive_archive_reason_check'
      AND pg_get_constraintdef(oid) LIKE '%edited%'
  ) THEN
    ALTER TABLE memory_archive ALTER COLUMN compaction_run_id DROP NOT NULL;
    ALTER TABLE memory_archive DROP CONSTRAINT IF EXISTS memory_archive_archive_reason_check;
    ALTER TABLE memory_archive ADD CONSTRAINT memory_archive_archive_reason_check
      CHECK (archive_reason IN ('duplicate', 'decay', 'edited'));
  END IF;
END $edited$;

-- Every edit adds a row now, and erasing a memory looks for its copies.
CREATE INDEX IF NOT EXISTS idx_memory_archive_source_record
  ON memory_archive (organization_id, source_record_id);
