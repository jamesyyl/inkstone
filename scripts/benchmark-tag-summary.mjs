import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Miniflare } from 'miniflare'
import { listActiveTagSummaries } from '../src/worker/db/tag-summary.ts'

const schema = readFileSync(new URL('../src/worker/db/schema.ts', import.meta.url), 'utf8')
const statements = [...schema.matchAll(/`(CREATE (?:UNIQUE )?(?:TABLE|INDEX) IF NOT EXISTS (?:notes\b|tags\b|note_tags\b|idx_notes_\w+|idx_tags_\w+|idx_note_tags_tag\b)[\s\S]*?)`/g)].map((match) => match[1])
assert(statements.length >= 12)
const legacy = `SELECT t.id, t.name, t.color, t.created_at,
  (SELECT COUNT(*) FROM note_tags nt JOIN notes n ON n.id = nt.note_id
    WHERE nt.tag_id = t.id AND n.user_id = t.user_id AND n.deleted_at IS NULL AND n.is_archived = 0) AS note_count
  FROM tags t WHERE t.user_id = ?1 ORDER BY t.name COLLATE NOCASE ASC`

const mf = new Miniflare({
  modules: true,
  script: 'export default { fetch() { return new Response("local benchmark") } }',
  compatibilityDate: '2026-05-01',
  d1Databases: { DB: 'tag-summary-benchmark' },
  d1Persist: false,
})

try {
  const db = await mf.getD1Database('DB')
  await db.batch(statements.map((sql) => db.prepare(sql)))
  for (const [noteCount, tagCount, linksPerNote] of [[200, 100, 2], [400, 200, 3]]) {
    const seed = []
    const owner = `owner-${noteCount}`
    for (const user of [owner, `member-${noteCount}`]) {
      for (let i = 0; i < tagCount; i++) {
        seed.push(db.prepare('INSERT INTO tags (id,user_id,name,created_at) VALUES (?1,?2,?3,1)')
          .bind(`${user}-t-${i}`, user, `Tag ${String(i).padStart(4, '0')}`))
      }
      for (let i = 0; i < noteCount; i++) {
        const note = `${user}-n-${i}`
        seed.push(db.prepare('INSERT INTO notes (id,user_id,created_at,updated_at,is_archived,deleted_at) VALUES (?1,?2,1,1,?3,?4)')
          .bind(note, user, Number(i % 7 === 0), i % 13 === 0 ? 1 : null))
        for (let j = 0; j < linksPerNote; j++) {
          const tag = (i * 11 + j * 13) % (tagCount - 5)
          seed.push(db.prepare('INSERT INTO note_tags VALUES (?1,?2)').bind(note, `${user}-t-${tag}`))
        }
      }
    }
    for (let i = 0; i < seed.length; i += 80) await db.batch(seed.slice(i, i + 80))
    const old = await db.prepare(legacy).bind(owner).all()
    let tagRows = 0
    const measuredDb = {
      prepare: (sql) => db.prepare(sql),
      async batch(queries) {
        const result = await db.batch(queries)
        tagRows += result.reduce((sum, entry) => sum + Number(entry.meta.rows_read), 0)
        return result
      },
    }
    const revised = await listActiveTagSummaries(measuredDb, owner)
    assert.deepEqual(revised, old.results)
    const oldRows = Number(old.meta.rows_read)
    const newRows = tagRows
    assert(oldRows > 0 && newRows > 0, 'Local D1 does not report row-read metrics')
    const reductionPercent = 100 * (1 - newRows / oldRows)
    assert(reductionPercent >= 90, 'Tag count row reads must decline by at least 90%')
    tagRows = 0
    let updateRows = 0
    for (let i = 0; i < 100; i++) {
      const update = await db.prepare('UPDATE notes SET updated_at = ?1 WHERE id = ?2 AND user_id = ?3')
        .bind(i + 2, `${owner}-n-${i % noteCount}`, owner).run()
      updateRows += Number(update.meta.rows_read)
      assert.deepEqual(await listActiveTagSummaries(measuredDb, owner), old.results)
    }
    console.log(JSON.stringify({ noteCount, tagCount, linksPerNote, oldRows, newRows, reductionPercent,
      tagQueryRows100: tagRows, updateRows100: updateRows, measuredRows100: tagRows + updateRows }))
    if (noteCount === 200) assert(tagRows + updateRows <= 100_000, 'Representative fixture exceeds 100,000 rows')
  }
} finally {
  await mf.dispose()
}
