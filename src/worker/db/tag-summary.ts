import type { TagRow } from './rows'

interface TagCountRow {
  tag_id: string
  note_count: number
}

export const ACTIVE_TAG_LIST_SQL = `SELECT t.id, t.name, t.color, t.created_at
  FROM tags t WHERE t.user_id = ?1 ORDER BY t.name COLLATE NOCASE ASC`

export const ACTIVE_TAG_COUNTS_SQL = `SELECT nt.tag_id, COUNT(*) AS note_count
  FROM note_tags nt INDEXED BY idx_note_tags_tag
  WHERE nt.tag_id IN (SELECT id FROM tags WHERE user_id = ?1)
    AND nt.note_id IN (SELECT id FROM notes
      WHERE user_id = ?1 AND deleted_at IS NULL AND is_archived = 0)
  GROUP BY nt.tag_id`

export async function listActiveTagSummaries(db: D1Database, userId: string): Promise<TagRow[]> {
  const [tags, counts] = await db.batch([
    db.prepare(ACTIVE_TAG_LIST_SQL).bind(userId),
    db.prepare(ACTIVE_TAG_COUNTS_SQL).bind(userId),
  ])
  const countsById = new Map((counts.results as TagCountRow[]).map((row) => [row.tag_id, row.note_count]))
  return (tags.results as TagRow[]).map((tag) => ({
    ...tag,
    note_count: countsById.get(tag.id) ?? 0,
  }))
}

export function activeTagSummarySql(tagCount: number): string {
  const placeholders = Array.from({ length: tagCount }, (_, index) => `?${index + 2}`).join(', ')
  return `SELECT t.id, t.name, t.color, t.created_at, COUNT(n.id) AS note_count
    FROM tags t
    LEFT JOIN note_tags nt ON nt.tag_id = t.id
    LEFT JOIN notes n ON n.id = nt.note_id AND n.user_id = t.user_id
      AND n.deleted_at IS NULL AND n.is_archived = 0
    WHERE t.user_id = ?1 AND t.id IN (${placeholders})
    GROUP BY t.id, t.name, t.color, t.created_at
    ORDER BY t.name COLLATE NOCASE ASC`
}
