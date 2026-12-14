/**
 * Image with wheel/pinch zoom, drag-to-pan and double-click zoom, used by the
 * vault viewer. Zoom state is owned by the parent so its toolbar and keyboard
 * shortcuts drive the same value.
 */

import React, { useEffect, useRef } from 'react';
import { Zoom, Box, FIT, zoomAt, panBy } from './image-zoom';

export type ZoomUpdate = (z: Zoom, box: Box) => Zoom;

interface ZoomableImageProps {
  src: string;
  alt: string;
  zoom: Zoom;
  /** Apply an update against the current zoom and the frame's fitted size. */
  onZoom: (update: ZoomUpdate) => void;
  frameRef: React.RefObject<HTMLDivElement | null>;
}

/** Fitted (untransformed) size of the frame the image is clipped to. */
export function frameBox(frame: HTMLElement | null): Box {
  return { width: frame?.offsetWidth ?? 0, height: frame?.offsetHeight ?? 0 };
}

/** Pointer position relative to the center of the (untransformed) frame. */
function fromCenter(frame: HTMLElement, clientX: number, clientY: number) {
  const r = frame.getBoundingClientRect();
  return { x: clientX - (r.left + r.width / 2), y: clientY - (r.top + r.height / 2) };
}

export const ZoomableImage: React.FC<ZoomableImageProps> = ({ src, alt, zoom, onZoom, frameRef }) => {
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);

  // Wheel needs a non-passive listener to stop the page from scrolling.
  // A trackpad pinch arrives as a wheel event with ctrlKey set.
  useEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const at = fromCenter(frame, e.clientX, e.clientY);
      const factor = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002));
      onZoom((z, box) => zoomAt(z, factor, at, box));
    };
    frame.addEventListener('wheel', onWheel, { passive: false });
    return () => frame.removeEventListener('wheel', onWheel);
  }, [onZoom, frameRef]);

  const onPointerDown = (e: React.PointerEvent) => {
    if (zoom.scale <= 1 || e.button !== 0) return;
    // Capture keeps the drag going outside the frame; if the pointer is
    // already gone it throws, and the drag still works inside the frame.
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* pointer gone */ }
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    drag.current = { id: d.id, x: e.clientX, y: e.clientY };
    onZoom((z, box) => panBy(z, dx, dy, box));
  };
  const endDrag = (e: React.PointerEvent) => {
    if (drag.current?.id === e.pointerId) drag.current = null;
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    const frame = frameRef.current;
    if (!frame) return;
    const at = fromCenter(frame, e.clientX, e.clientY);
    onZoom((z, box) => (z.scale > 1 ? { ...FIT } : zoomAt(z, 2, at, box)));
  };

  const zoomed = zoom.scale > 1;
  return (
    <div
      ref={frameRef}
      className={`vault-media-zoom${zoomed ? ' vault-media-zoom--zoomed' : ''}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={onDoubleClick}
    >
      <img
        src={src}
        alt={alt}
        draggable={false}
        style={{ transform: `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.scale})` }}
      />
    </div>
  );
};
