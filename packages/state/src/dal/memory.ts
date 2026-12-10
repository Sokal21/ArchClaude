/**
 * Memory chunks DAL — provides full-text search over campaign memory.
 *
 * Architecture: memory_chunks stores text fragments from markdown files
 * (session summaries, NPC notes, lore, etc). The FTS5 virtual table
 * (memory_chunks_fts) enables keyword search. Triggers keep them in sync.
 *
 * In Phase 5, entity tagging and query rewrite will enhance recall.
 * For now, this is naive keyword search — sufficient for early playtests.
 */

import type { Database } from "better-sqlite3";
import type { MemoryChunk, MemoryKind } from "@archclaude/shared";
import { fromJson, toJson } from "./json-helpers.js";

interface MemoryChunkRow {
  id: number;
  kind: string;
  text: string;
  source_file: string | null;
  source_session: number | null;
  tags_json: string | null;
  created_at: string;
}

function rowToChunk(row: MemoryChunkRow): MemoryChunk {
  return {
    ...row,
    kind: row.kind as MemoryKind,
    tags_json: fromJson<string[]>(row.tags_json),
  };
}

export class MemoryDAL {
  constructor(private db: Database) {}

  getById(id: number): MemoryChunk | undefined {
    const row = this.db
      .prepare("SELECT * FROM memory_chunks WHERE id = ?")
      .get(id) as MemoryChunkRow | undefined;
    return row ? rowToChunk(row) : undefined;
  }

  /**
   * Full-text search over memory chunks. Returns ranked results.
   *
   * The query is tried as FTS5 syntax first (so `"grey exchange" OR vault`
   * works). If that is a syntax error (apostrophes, `?`, stray quotes) or
   * finds nothing, it falls back to OR-ing the query's words, which suits
   * natural-language questions like "what did Corvus say about the vault?".
   */
  search(query: string, limit = 20): MemoryChunk[] {
    let rows: MemoryChunkRow[] = [];
    try {
      rows = this.match(query, limit);
    } catch {
      rows = [];
    }
    if (rows.length === 0) {
      const loose = toLooseFTSQuery(query);
      if (loose && loose !== query) rows = this.match(loose, limit);
    }
    return rows.map(rowToChunk);
  }

  private match(ftsQuery: string, limit: number): MemoryChunkRow[] {
    return this.db
      .prepare(
        `SELECT mc.* FROM memory_chunks mc
         JOIN memory_chunks_fts fts ON mc.id = fts.rowid
         WHERE memory_chunks_fts MATCH ?
         ORDER BY rank
         LIMIT ?`,
      )
      .all(ftsQuery, limit) as MemoryChunkRow[];
  }

  /** Search with tag filtering. Tags are AND-matched. */
  searchWithTags(
    query: string,
    tags: string[],
    limit = 20,
  ): MemoryChunk[] {
    // FTS5 search first, then filter by tags in JS
    // (tag filtering in SQL would require JSON1 extension or complex LIKE patterns)
    const all = this.search(query, limit * 3); // overfetch to compensate for filtering
    const filtered = all.filter((chunk) => {
      if (!chunk.tags_json) return false;
      return tags.every((tag) => chunk.tags_json!.includes(tag));
    });
    return filtered.slice(0, limit);
  }

  listBySource(sourceFile: string): MemoryChunk[] {
    const rows = this.db
      .prepare("SELECT * FROM memory_chunks WHERE source_file = ? ORDER BY id")
      .all(sourceFile) as MemoryChunkRow[];
    return rows.map(rowToChunk);
  }

  listByKind(kind: MemoryKind): MemoryChunk[] {
    const rows = this.db
      .prepare("SELECT * FROM memory_chunks WHERE kind = ? ORDER BY id")
      .all(kind) as MemoryChunkRow[];
    return rows.map(rowToChunk);
  }

  create(data: {
    kind: MemoryKind;
    text: string;
    source_file?: string;
    source_session?: number;
    tags_json?: string[];
  }): MemoryChunk {
    const info = this.db
      .prepare(
        `INSERT INTO memory_chunks (kind, text, source_file, source_session, tags_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        data.kind,
        data.text,
        data.source_file ?? null,
        data.source_session ?? null,
        toJson(data.tags_json),
        new Date().toISOString(),
      );
    return this.getById(info.lastInsertRowid as number)!;
  }

  /** Delete all chunks from a given source file (used before re-indexing). */
  deleteBySource(sourceFile: string): number {
    return this.db
      .prepare("DELETE FROM memory_chunks WHERE source_file = ?")
      .run(sourceFile).changes;
  }

  delete(id: number): boolean {
    return this.db.prepare("DELETE FROM memory_chunks WHERE id = ?").run(id)
      .changes > 0;
  }
}

const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "not", "of", "to", "in", "on", "at", "for", "with", "by",
  "is", "are", "was", "were", "be", "did", "do", "does", "what", "who", "where", "when",
  "how", "why", "about", "that", "this", "it", "he", "she", "they", "we", "you",
  "el", "la", "los", "las", "un", "una", "de", "del", "que", "en", "con", "por", "y", "o",
  "qué", "quién", "dónde", "cuándo", "cómo", "sobre",
]);

/** Words of a natural-language query, quoted and OR-ed for FTS5. */
export function toLooseFTSQuery(query: string): string {
  const words = (query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
    (w) => w.length > 1 && !STOPWORDS.has(w),
  );
  return [...new Set(words)].map((w) => `"${w}"`).join(" OR ");
}
