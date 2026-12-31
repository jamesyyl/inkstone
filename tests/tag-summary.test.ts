import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { ACTIVE_TAG_COUNTS_SQL, activeTagSummarySql, listActiveTagSummaries } from '../src/worker/db/tag-summary'

let db: DatabaseSync

function adapter(): D1Database {
  return {
    prepare(sql: string) {
      return {
        bind(userId: string) {
          return () => ({ results: db.prepare(sql).all({ 1: userId }) })
        },
      }
    },
    async batch(statements: (() => unknown)[]) {
      return statements.map((statement) => statement())
    },
  } as unknown as D1Database
}
const legacy = `SELECT t.id, t.name, t.color, t.created_at,
  (SELECT COUNT(*) FROM note_tags nt JOIN notes n ON n.id = nt.note_id
    WHERE nt.tag_id = t.id AND n.user_id = t.user_id
      AND n.deleted_at IS NULL AND n.is_archived = 0) AS note_count
  FROM tags t WHERE t.user_id = ?1 ORDER BY t.name COLLATE NOCASE ASC`

beforeEach(() => {
  db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE tags (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL,
      color TEXT, is_manual INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
    CREATE UNIQUE INDEX idx_tags_unique ON tags(user_id, name);
    CREATE INDEX idx_tags_name_nocase ON tags(user_id, name COLLATE NOCASE);
    CREATE TABLE notes (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, deleted_at INTEGER,
      is_archived INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX idx_notes_user_updated ON notes(user_id, deleted_at, is_archived, updated_at DESC);
    CREATE INDEX idx_notes_user_id ON notes(user_id, id);
    CREATE TABLE note_tags (note_id TEXT NOT NULL, tag_id TEXT NOT NULL, PRIMARY KEY (note_id, tag_id));
    CREATE INDEX idx_note_tags_tag ON note_tags(tag_id);
    INSERT INTO tags VALUES
      ('a', 'owner', 'Alpha', '#aabbcc', 0, 100),
      ('b', 'owner', 'bravo', NULL, 0, 200),
      ('zero', 'owner', 'empty', NULL, 1, 300),
      ('foreign', 'member', 'Alpha', NULL, 0, 400);
    INSERT INTO notes VALUES
      ('active-1', 'owner', NULL, 0, 1),
      ('active-2', 'owner', NULL, 0, 2),
      ('archive', 'owner', NULL, 1, 3),
      ('trash', 'owner', 99, 0, 4),
      ('other-user', 'member', NULL, 0, 5);
    INSERT INTO note_tags VALUES
      ('active-1', 'a'), ('active-1', 'b'), ('active-2', 'a'),
      ('archive', 'a'), ('trash', 'a'), ('other-user', 'a'),
      ('other-user', 'foreign'), ('active-1', 'foreign'), ('missing-note', 'a');
  `)
})

afterEach(() => db.close())

it('preserves all active tag counts, metadata, sorting and empty tags', async () => {
  const actual = await listActiveTagSummaries(adapter(), 'owner')
  expect(actual).toEqual(db.prepare(legacy).all({ 1: 'owner' }))
  expect(actual.map(({ id, note_count }) => [id, note_count])).toEqual([
    ['a', 2], ['b', 1], ['zero', 0],
  ])
  expect(actual[0]).toMatchObject({ name: 'Alpha', color: '#aabbcc', created_at: 100 })
})

it('filters single and batched tag IDs without leaking another account', async () => {
  expect(db.prepare(activeTagSummarySql(1)).all({ 1: 'owner', 2: 'foreign' })).toEqual([])
  expect(db.prepare(activeTagSummarySql(1)).all({ 1: 'owner', 2: 'zero' })[0])
    .toMatchObject({ id: 'zero', note_count: 0 })
  expect(db.prepare(activeTagSummarySql(4)).all({
    1: 'owner', 2: 'b', 3: 'a', 4: 'foreign', 5: 'missing',
  }).map(({ id, note_count }) => [id, note_count])).toEqual([['a', 2], ['b', 1]])
  expect(await listActiveTagSummaries(adapter(), 'member'))
    .toEqual(db.prepare(legacy).all({ 1: 'member' }))
})

it('updates counts after archive, restore, trash and membership changes', () => {
  const count = () => db.prepare(activeTagSummarySql(1)).get({ 1: 'owner', 2: 'a' })?.note_count
  expect(count()).toBe(2)
  db.exec("UPDATE notes SET is_archived = 1 WHERE id = 'active-1'")
  expect(count()).toBe(1)
  db.exec("UPDATE notes SET is_archived = 0 WHERE id = 'archive'")
  expect(count()).toBe(2)
  db.exec("UPDATE notes SET deleted_at = NULL WHERE id = 'trash'")
  expect(count()).toBe(3)
  db.exec("DELETE FROM note_tags WHERE note_id = 'active-2' AND tag_id = 'a'")
  expect(count()).toBe(2)
})

it('bounds the full count to indexed relations and uncorrelated account filters', () => {
  const details = db.prepare('EXPLAIN QUERY PLAN ' + ACTIVE_TAG_COUNTS_SQL)
    .all({ 1: 'owner' }).map(({ detail }) => String(detail))
  expect(details.join(' ')).not.toContain('CORRELATED')
  expect(details.some((detail) => detail.includes('idx_note_tags_tag'))).toBe(true)
  const subset = db.prepare('EXPLAIN QUERY PLAN ' + activeTagSummarySql(1))
    .all({ 1: 'owner', 2: 'a' }).map(({ detail }) => String(detail))
  expect(subset.join(' ')).not.toContain('CORRELATED')
})
