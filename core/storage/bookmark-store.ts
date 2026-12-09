/**
 * Bookmark Store (vault-bound)
 *
 * Bookmarks live in their own SQLCipher database inside the vault directory,
 * keyed by a key derived from the vault master key. The store is open only
 * while the vault is unlocked: locking closes it, and without the vault
 * password nothing on disk reveals a bookmark. (The main volary.db is keyed
 * by a file that sits next to it, so it does not protect anything from
 * someone who can read the profile folder.)
 *
 * @module core/storage/bookmark-store
 */

import Database from 'better-sqlite3-multiple-ciphers';

/** Thrown when bookmarks are used while the vault is locked. */
export class BookmarksLockedError extends Error {
  constructor() {
    super('Bookmarks are locked: unlock the vault to use them');
    this.name = 'BookmarksLockedError';
  }
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS bookmarks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    parent_id INTEGER REFERENCES bookmarks(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    url TEXT,
    position INTEGER NOT NULL DEFAULT 0,
    is_folder INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
  );
  CREATE INDEX IF NOT EXISTS idx_bookmarks_parent ON bookmarks(parent_id);
  CREATE INDEX IF NOT EXISTS idx_bookmarks_url ON bookmarks(url);
  INSERT OR IGNORE INTO bookmarks (id, parent_id, title, url, is_folder) VALUES (1, NULL, 'Bookmarks Bar', NULL, 1);
  INSERT OR IGNORE INTO bookmarks (id, parent_id, title, url, is_folder) VALUES (2, NULL, 'Other Bookmarks', NULL, 1);
`;

let store: Database.Database | null = null;

/**
 * Open (or create) the bookmark database at `filePath`, encrypted with
 * `keyHex` (hex of a 256-bit key). Throws if the key does not open it.
 */
export function openBookmarkStore(filePath: string, keyHex: string): void {
  if (!/^[0-9a-f]{64}$/i.test(keyHex)) {
    throw new Error('Bookmark store key must be 32 bytes of hex');
  }
  closeBookmarkStore();

  const db = new Database(filePath);
  try {
    db.pragma(`cipher='sqlcipher'`);
    db.pragma('legacy=4');
    // Raw key: the vault already derived it with Argon2id + HKDF, so skip
    // SQLCipher's own passphrase KDF.
    db.pragma(`key="x'${keyHex}'"`);
    db.pragma('journal_mode = WAL'); // first read: throws on a wrong key
    db.pragma('foreign_keys = ON');
    db.exec(SCHEMA);
  } catch (error) {
    db.close();
    throw error;
  }
  store = db;
}

export function closeBookmarkStore(): void {
  if (store) {
    store.close();
    store = null;
  }
}

export function isBookmarkStoreOpen(): boolean {
  return store !== null;
}

/** The open bookmark database; throws BookmarksLockedError while locked. */
export function getBookmarkDatabase(): Database.Database {
  if (!store) throw new BookmarksLockedError();
  return store;
}

interface LegacyRow {
  id: number;
  title: string;
  url: string | null;
  position: number;
  is_folder: number;
  created_at: number;
}

/**
 * Move bookmarks that older versions kept in the main database into the
 * vault store, then delete them from the main database and compact it so
 * the old rows don't linger in free pages. Returns how many were moved.
 */
export function importLegacyBookmarks(source: Database.Database): number {
  const target = getBookmarkDatabase();

  const hasTable = source.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bookmarks'"
  ).get();
  if (!hasTable) return 0;

  const children = source.prepare(
    'SELECT id, title, url, position, is_folder, created_at FROM bookmarks WHERE parent_id = ? ORDER BY position, id'
  );
  const nextPos = target.prepare(
    'SELECT COALESCE(MAX(position), -1) + 1 AS pos FROM bookmarks WHERE parent_id = ?'
  );
  const insert = target.prepare(
    'INSERT INTO bookmarks (parent_id, title, url, position, is_folder, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  );

  let moved = 0;
  const copy = (sourceParent: number, targetParent: number): void => {
    for (const row of children.all(sourceParent) as LegacyRow[]) {
      const { pos } = nextPos.get(targetParent) as { pos: number };
      const result = insert.run(targetParent, row.title, row.url, pos, row.is_folder, row.created_at);
      moved++;
      if (row.is_folder === 1) copy(row.id, Number(result.lastInsertRowid));
    }
  };

  target.transaction(() => {
    copy(1, 1);
    copy(2, 2);
  })();

  // Also catches rows orphaned from the roots, which the copy can't reach.
  const leftover = source.prepare('SELECT COUNT(*) AS n FROM bookmarks WHERE id > 2').get() as { n: number };
  if (leftover.n > 0) {
    source.prepare('DELETE FROM bookmarks WHERE id > 2').run();
    source.pragma('wal_checkpoint(TRUNCATE)');
    source.exec('VACUUM');
  }
  return moved;
}
