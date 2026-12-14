/**
 * Vault Media gallery
 *
 * Shows media saved to the encrypted vault. Files are decrypted in the main
 * process only while the vault is unlocked and handed to this view as bytes;
 * previews live in in-memory blob: URLs that are revoked when the gallery
 * closes or the vault locks. Nothing decrypted is written to disk except an
 * explicit "Export" to a path the user picks.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import './VaultMedia.css';
import { groupByName } from './media-groups';
import { carouselOrder, stepIndex } from './media-carousel';
import { FIT, MAX_SCALE, Zoom, zoomAt } from './image-zoom';
import { ZoomableImage, ZoomUpdate, frameBox } from './ZoomableImage';

const ZOOM_STEP = 1.25;

interface MediaEntry {
  id: string;
  name: string;
  type: 'image' | 'video' | 'audio';
  mime: string;
  size: number;
  savedAt: number;
  sourceUrl?: string;
}

interface VaultMediaProps {
  isOpen: boolean;
  isUnlocked: boolean;
  onClose: () => void;
  onRequestUnlock: () => void;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const THUMB_LIMIT = 25 * 1024 * 1024; // don't auto-decrypt huge files for thumbnails

export const VaultMedia: React.FC<VaultMediaProps> = ({ isOpen, isUnlocked, onClose, onRequestUnlock }) => {
  const [items, setItems] = useState<MediaEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [thumbs, setThumbs] = useState<Record<string, string>>({});
  const [viewing, setViewing] = useState<{ entry: MediaEntry; url: string } | null>(null);
  const [zoom, setZoom] = useState<Zoom>(FIT);
  const zoomFrameRef = useRef<HTMLDivElement>(null);
  const urlsRef = useRef<Set<string>>(new Set());
  // Bumped on every viewer change so a slow decrypt can't replace a newer item.
  const viewSeq = useRef(0);
  const closeRef = useRef<HTMLButtonElement>(null);

  const track = (url: string) => { urlsRef.current.add(url); return url; };
  const revokeAll = useCallback(() => {
    viewSeq.current++;
    for (const u of urlsRef.current) URL.revokeObjectURL(u);
    urlsRef.current.clear();
    setThumbs({});
    setViewing(null);
  }, []);

  const decrypt = async (id: string): Promise<{ entry: MediaEntry; url: string } | null> => {
    const res = await window.volary.vaultMedia.read(id);
    if (!res?.success || !res.data || !res.entry) return null;
    const blob = new Blob([new Uint8Array(res.data)], { type: res.entry.mime });
    return { entry: res.entry, url: track(URL.createObjectURL(blob)) };
  };

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await window.volary.vaultMedia.list();
      if (res.locked) { setItems([]); return; }
      setItems(res.items);
      for (const item of res.items as MediaEntry[]) {
        if (item.type !== 'image' || item.size > THUMB_LIMIT) continue;
        const d = await decrypt(item.id);
        if (d) setThumbs((t) => ({ ...t, [item.id]: d.url }));
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  // Load when opened/unlocked; drop every decrypted preview on close or lock
  useEffect(() => {
    if (isOpen && isUnlocked) {
      load();
    } else {
      revokeAll();
      setItems([]);
    }
  }, [isOpen, isUnlocked, load, revokeAll]);

  useEffect(() => () => revokeAll(), [revokeAll]);

  useEffect(() => {
    if (isOpen) closeRef.current?.focus();
  }, [isOpen]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      if (viewing) closeViewer(); else onClose();
    }
  };

  // Viewer-only decrypts (videos, audio, large images) are released as soon
  // as the viewer moves off them; thumbnails stay for the grid.
  const releaseViewerUrl = (v: { entry: MediaEntry; url: string } | null) => {
    if (!v || thumbs[v.entry.id] === v.url) return;
    URL.revokeObjectURL(v.url);
    urlsRef.current.delete(v.url);
  };

  const showViewer = (next: { entry: MediaEntry; url: string } | null) => {
    setViewing((prev) => {
      if (prev && prev.url !== next?.url) releaseViewerUrl(prev);
      return next;
    });
  };

  const closeViewer = () => { viewSeq.current++; showViewer(null); };

  const openItem = async (item: MediaEntry) => {
    const seq = ++viewSeq.current;
    const existing = thumbs[item.id];
    if (existing) { showViewer({ entry: item, url: existing }); return; }
    const d = await decrypt(item.id);
    if (seq !== viewSeq.current) { releaseViewerUrl(d); return; }
    if (d) { setError(null); showViewer(d); } else setError('Could not decrypt this file');
  };

  const exportItem = async (item: MediaEntry) => {
    const res = await window.volary.vaultMedia.export(item.id);
    if (!res.success && res.message !== 'Cancelled') setError(res.message || 'Export failed');
  };

  const deleteItem = async (item: MediaEntry) => {
    if (!window.confirm(`Delete "${item.name}" from the vault? This cannot be undone.`)) return;
    const res = await window.volary.vaultMedia.delete(item.id);
    if (!res.success) { setError('Delete failed'); return; }
    const url = thumbs[item.id];
    if (url) { URL.revokeObjectURL(url); urlsRef.current.delete(url); }
    if (viewing?.entry.id === item.id) closeViewer();
    setItems((list) => list.filter((i) => i.id !== item.id));
  };

  // Only images group by name for now; videos and audio stay under Other.
  const { groups, ungrouped } = groupByName(items, (item) => item.type === 'image');
  const order = carouselOrder(groups, ungrouped);
  const viewIndex = viewing ? order.findIndex((i) => i.id === viewing.entry.id) : -1;

  // Every item opens at fit.
  useEffect(() => { setZoom(FIT); }, [viewing?.url]);

  const applyZoom = useCallback((update: ZoomUpdate) => {
    setZoom((z) => update(z, frameBox(zoomFrameRef.current)));
  }, []);
  const zoomBy = (factor: number) => applyZoom((z, box) => zoomAt(z, factor, { x: 0, y: 0 }, box));

  const step = (delta: number) => {
    const next = stepIndex(order.length, viewIndex, delta);
    if (next >= 0 && next !== viewIndex) void openItem(order[next]!);
  };

  // Arrow keys page the viewer. Listen on window: clicking the image moves
  // focus to <body>, outside the overlay's own key handler.
  const stepRef = useRef(step);
  stepRef.current = step;
  const zoomByRef = useRef(zoomBy);
  zoomByRef.current = zoomBy;
  const isImage = viewing?.entry.type === 'image';
  useEffect(() => {
    if (!viewing) return;
    const onKey = (e: KeyboardEvent) => {
      // A focused video/audio element uses these keys itself.
      if (e.target instanceof HTMLMediaElement) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return; // leave app shortcuts alone
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        stepRef.current(e.key === 'ArrowRight' ? 1 : -1);
        return;
      }
      if (!isImage) return;
      if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomByRef.current(ZOOM_STEP); }
      else if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomByRef.current(1 / ZOOM_STEP); }
      else if (e.key === '0') { e.preventDefault(); setZoom(FIT); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [viewing, isImage]);

  if (!isOpen) return null;

  const renderGrid = (list: MediaEntry[]) => (
    <ul className="vault-media-grid">
      {list.map((item) => (
        <li key={item.id} className="vault-media-card">
          <button className="vault-media-thumb" onClick={() => openItem(item)} aria-label={`View ${item.name}`}>
            {thumbs[item.id]
              ? <img src={thumbs[item.id]} alt="" />
              : <span className="vault-media-icon">{item.type === 'video' ? '🎬' : item.type === 'audio' ? '🎵' : '🖼️'}</span>}
          </button>
          <div className="vault-media-meta">
            <span className="vault-media-name" title={item.name}>{item.name}</span>
            <span className="vault-media-size">{formatSize(item.size)} · {new Date(item.savedAt).toLocaleDateString()}</span>
          </div>
          <div className="vault-media-actions">
            <button className="vault-media-btn" onClick={() => exportItem(item)}>Export</button>
            <button className="vault-media-btn vault-media-btn--danger" onClick={() => deleteItem(item)}>Delete</button>
          </div>
        </li>
      ))}
    </ul>
  );

  return (
    <div className="vault-media-overlay" onKeyDown={onKeyDown} role="dialog" aria-modal="true" aria-labelledby="vault-media-title">
      <div className="vault-media-modal">
        <header className="vault-media-header">
          <h1 id="vault-media-title">🔒 Saved Media</h1>
          <span className="vault-media-sub">Encrypted with your vault password</span>
          <button ref={closeRef} className="vault-media-close" onClick={onClose} aria-label="Close saved media">×</button>
        </header>

        {!isUnlocked ? (
          <div className="vault-media-empty">
            <p>The vault is locked. Unlock it to view your saved media.</p>
            <button className="vault-media-btn vault-media-btn--primary" onClick={onRequestUnlock}>Unlock Vault</button>
          </div>
        ) : (
          <>
            {error && <div className="vault-media-error" role="alert">{error}</div>}
            {loading && items.length === 0 && <div className="vault-media-empty">Decrypting…</div>}
            {!loading && items.length === 0 && !error && (
              <div className="vault-media-empty">
                <p>No saved media yet.</p>
                <p className="vault-media-hint">Right-click an image or video on any page and choose “Save to Vault”.</p>
              </div>
            )}
            {items.length > 0 && (
              <div className="vault-media-scroll">
                {groups.length === 0
                  ? renderGrid(items)
                  : (
                    <>
                      {groups.map((g) => (
                        <details key={g.key} className="vault-media-group" open>
                          <summary className="vault-media-group-title">
                            {g.label} <span className="vault-media-group-count">{g.items.length}</span>
                          </summary>
                          {renderGrid(g.items)}
                        </details>
                      ))}
                      {ungrouped.length > 0 && (
                        <details className="vault-media-group" open>
                          <summary className="vault-media-group-title">
                            Other <span className="vault-media-group-count">{ungrouped.length}</span>
                          </summary>
                          {renderGrid(ungrouped)}
                        </details>
                      )}
                    </>
                  )}
              </div>
            )}
          </>
        )}
      </div>

      {viewing && (
        <div className="vault-media-viewer" role="dialog" aria-label={viewing.entry.name}>
          {/* Clicking outside the item closes the viewer; Escape is the keyboard path. */}
          <div className="vault-media-viewer-backdrop" role="presentation" onClick={closeViewer} />
          {order.length > 1 && (
            <button
              className="vault-media-nav vault-media-nav--prev"
              onClick={() => step(-1)}
              aria-label="Previous item"
            >‹</button>
          )}
          <div className="vault-media-viewer-body">
            {viewing.entry.type === 'video' && <video key={viewing.url} src={viewing.url} controls autoPlay />}
            {viewing.entry.type === 'audio' && <audio key={viewing.url} src={viewing.url} controls autoPlay />}
            {viewing.entry.type === 'image' && (
              <ZoomableImage
                src={viewing.url}
                alt={viewing.entry.name}
                zoom={zoom}
                onZoom={applyZoom}
                frameRef={zoomFrameRef}
              />
            )}
            <div className="vault-media-viewer-bar">
              {viewIndex >= 0 && order.length > 1 && (
                <span className="vault-media-viewer-pos" aria-live="polite">{viewIndex + 1} / {order.length}</span>
              )}
              <span className="vault-media-viewer-name">{viewing.entry.name}</span>
              {isImage && (
                <div className="vault-media-zoom-controls" role="group" aria-label="Zoom">
                  <button className="vault-media-btn" onClick={() => zoomBy(1 / ZOOM_STEP)} disabled={zoom.scale <= 1} aria-label="Zoom out" title="Zoom out (-)">−</button>
                  <span className="vault-media-zoom-level" aria-live="polite">{Math.round(zoom.scale * 100)}%</span>
                  <button className="vault-media-btn" onClick={() => zoomBy(ZOOM_STEP)} disabled={zoom.scale >= MAX_SCALE} aria-label="Zoom in" title="Zoom in (+)">+</button>
                  <button className="vault-media-btn" onClick={() => setZoom(FIT)} disabled={zoom.scale <= 1} title="Fit to window (0)">Fit</button>
                </div>
              )}
              <button className="vault-media-btn" onClick={() => exportItem(viewing.entry)}>Export</button>
              <button className="vault-media-btn" onClick={closeViewer}>Close</button>
            </div>
          </div>
          {order.length > 1 && (
            <button
              className="vault-media-nav vault-media-nav--next"
              onClick={() => step(1)}
              aria-label="Next item"
            >›</button>
          )}
        </div>
      )}
    </div>
  );
};
