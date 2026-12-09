import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { randomBytes } from 'crypto';
import { initDatabase, closeDatabase, getDatabase } from '../../../core/storage/database';
import {
  openBookmarkStore, closeBookmarkStore, isBookmarkStoreOpen,
  importLegacyBookmarks, BookmarksLockedError,
} from '../../../core/storage/bookmark-store';
import {
  createBookmark, getBookmarkTree, isBookmarked, searchBookmarks,
} from '../../../core/storage/repositories/bookmarks';

describe('vault-bound bookmark store', () => {
  let dir: string;
  let file: string;
  const key = randomBytes(32).toString('hex');

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'volary-bm-'));
    file = path.join(dir, 'bookmarks.db');
    initDatabase(dir);
  });

  afterEach(() => {
    closeBookmarkStore();
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses every bookmark operation while locked', () => {
    expect(isBookmarkStoreOpen()).toBe(false);
    expect(() => getBookmarkTree(1)).toThrow(BookmarksLockedError);
    expect(() => createBookmark(1, 'x', 'https://x.test')).toThrow(BookmarksLockedError);
    expect(() => isBookmarked('https://x.test')).toThrow(BookmarksLockedError);
  });

  it('keeps bookmarks across lock and unlock with the same key', () => {
    openBookmarkStore(file, key);
    createBookmark(1, 'Secret', 'https://secret.example');
    closeBookmarkStore();
    expect(() => searchBookmarks('Secret')).toThrow(BookmarksLockedError);

    openBookmarkStore(file, key);
    expect(isBookmarked('https://secret.example')?.title).toBe('Secret');
  });

  it('cannot be opened with another key, and is not readable on disk', () => {
    openBookmarkStore(file, key);
    createBookmark(1, 'Secret', 'https://secret.example');
    closeBookmarkStore();

    expect(() => openBookmarkStore(file, randomBytes(32).toString('hex'))).toThrow();
    expect(isBookmarkStoreOpen()).toBe(false);
    expect(readFileSync(file).includes(Buffer.from('secret.example'))).toBe(false);
  });

  it('moves bookmarks from the main database into the vault and deletes them there', () => {
    const main = getDatabase();
    const folder = main.prepare(
      "INSERT INTO bookmarks (parent_id, title, url, position, is_folder) VALUES (1, 'Work', NULL, 0, 1)"
    ).run().lastInsertRowid;
    main.prepare("INSERT INTO bookmarks (parent_id, title, url, position, is_folder) VALUES (?, 'Docs', 'https://docs.test', 0, 0)").run(folder);
    main.prepare("INSERT INTO bookmarks (parent_id, title, url, position, is_folder) VALUES (2, 'News', 'https://news.test', 0, 0)").run();

    openBookmarkStore(file, key);
    expect(importLegacyBookmarks(main)).toBe(3);

    const bar = getBookmarkTree(1)!;
    expect(bar.children?.[0]?.title).toBe('Work');
    expect(bar.children?.[0]?.children?.[0]?.url).toBe('https://docs.test');
    expect(getBookmarkTree(2)!.children?.[0]?.url).toBe('https://news.test');

    const left = main.prepare('SELECT COUNT(*) AS n FROM bookmarks WHERE id > 2').get() as { n: number };
    expect(left.n).toBe(0);
    // Running it again moves nothing new.
    expect(importLegacyBookmarks(main)).toBe(0);
  });

  it('rejects malformed keys', () => {
    expect(() => openBookmarkStore(file, "abc'; DROP TABLE x; --")).toThrow();
  });
});
