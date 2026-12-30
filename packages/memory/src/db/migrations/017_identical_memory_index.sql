-- 017_identical_memory_index: every save looks for an active memory with the same content in its scope.
-- Without an index that reads all memories of the project, and the saves of one project wait for each other meanwhile.

CREATE INDEX IF NOT EXISTS idx_memory_records_scope_content
  ON memory_records (organization_id, scope_type, scope_id, hashtextextended(content, 0));
