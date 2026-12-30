import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// Raise it when an older version can no longer read or continue the records.
const VERSION = 1

const busy = (error) => error.errcode === 5

/** One folder holds one task. SQLite releases the lock when its process dies, so no stale lock is ever deleted. */
export function openJournal(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(directory, 'task.sqlite'), { timeout: 5000 })
  const { user_version: found } = db.prepare('PRAGMA user_version').get()
  if (found > VERSION) { db.close(); throw new Error(`the records of this task have version ${found}, but this Ariadne supports up to version ${VERSION}; use the newer Ariadne that wrote them. Nothing was changed`) }
  db.exec('CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL) STRICT')
  const read = (row) => ({ ...JSON.parse(row.data), seq: row.seq, at: row.at, type: row.type })
  const events = () => db.prepare('SELECT * FROM events ORDER BY seq').all().map(read)
  const opened = events().at(-1)?.seq ?? 0
  return {
    events,
    add: (type, data = {}) => {
      // Not when the records are only read: they can be in a read-only archive.
      if (found < VERSION) db.exec(`PRAGMA user_version = ${VERSION}`)
      return Number(db.prepare('INSERT INTO events(at, type, data) VALUES (?, ?, ?)').run(new Date().toISOString(), type, JSON.stringify(data)).lastInsertRowid)
    },
    update: (seq, data) => db.prepare('UPDATE events SET data = json_patch(data, ?) WHERE seq = ?').run(JSON.stringify(data), seq),
    stopRequested: () => events().some((event) => event.type === 'stop' && event.seq > opened),
    lock() {
      const owner = new DatabaseSync(join(directory, 'owner.sqlite'), { timeout: 500 })
      try { owner.exec('BEGIN EXCLUSIVE') }
      catch (error) { owner.close(); if (busy(error)) return null; throw error }
      return { release: () => owner.close() }
    },
    close: () => db.close(),
  }
}
