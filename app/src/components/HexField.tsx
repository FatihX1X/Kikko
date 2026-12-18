import { useEffect, useRef } from "react";

/**
 * The kikkō lattice behind the welcome screen, drawn on a canvas. Plates near the
 * pointer light up and fade slowly, a click sends a ring outwards, and a few plates
 * glow on their own now and then. With reduced motion it is a still pattern.
 */

const R = 30; // plate radius in CSS pixels
const REACH = 120; // how far the pointer lights plates
const DECAY = 0.955; // energy kept per frame (60 fps): a soft trail behind the pointer
const RING_MS = 1300;
const RING_SPEED = 0.55; // px per ms

interface Cell {
  x: number;
  y: number;
  e: number; // 0..1
}

export function HexField({ className = "" }: { className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

    let cells: Cell[] = [];
    let w = 0;
    let h = 0;
    let dpr = 1;
    let raf = 0;
    let pointer: { x: number; y: number } | null = null;
    const rings: { x: number; y: number; t0: number }[] = [];
    let lastTwinkle = 0;
    let started = performance.now();

    const hexPath = (cx: number, cy: number, r: number) => {
      ctx.beginPath();
      for (let i = 0; i < 6; i++) {
        const a = (Math.PI / 3) * i - Math.PI / 2;
        const px = cx + r * Math.cos(a);
        const py = cy + r * Math.sin(a);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
    };

    const layout = () => {
      const rect = canvas.getBoundingClientRect();
      w = rect.width;
      h = rect.height;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const cw = Math.sqrt(3) * R;
      const ch = 1.5 * R;
      const next: Cell[] = [];
      for (let row = -1; row * ch < h + R * 2; row++) {
        const off = row % 2 === 0 ? 0 : cw / 2;
        for (let col = -1; col * cw < w + cw; col++) {
          next.push({ x: col * cw + off, y: row * ch, e: 0 });
        }
      }
      cells = next;
    };

    /** How visible the lattice is at x: faint behind the text on the left, fuller on the right. */
    const fadeAt = (x: number, y: number) => {
      const fx = w > 860 ? Math.min(1, Math.max(0.25, (x / w - 0.2) * 1.6)) : 0.55;
      const fy = Math.min(1, Math.max(0, 1.15 - Math.abs(y / h - 0.5) * 1.2));
      return fx * fy;
    };

    const draw = (now: number) => {
      ctx.clearRect(0, 0, w, h);
      const intro = reduce ? 1 : Math.min(1, (now - started) / 1400);

      // Energy from the pointer, rings and the odd twinkle.
      if (!reduce) {
        if (pointer) {
          for (const c of cells) {
            const d = Math.hypot(c.x - pointer.x, c.y - pointer.y);
            if (d < REACH) c.e = Math.max(c.e, 1 - d / REACH);
          }
        }
        for (let i = rings.length - 1; i >= 0; i--) {
          const ring = rings[i]!;
          const age = now - ring.t0;
          if (age > RING_MS) {
            rings.splice(i, 1);
            continue;
          }
          const radius = age * RING_SPEED;
          const strength = 0.85 * (1 - age / RING_MS);
          for (const c of cells) {
            const d = Math.abs(Math.hypot(c.x - ring.x, c.y - ring.y) - radius);
            if (d < R) c.e = Math.max(c.e, strength * (1 - d / R));
          }
        }
        if (now - lastTwinkle > 260 && cells.length) {
          lastTwinkle = now;
          const c = cells[Math.floor(Math.random() * cells.length)]!;
          c.e = Math.max(c.e, 0.35 + Math.random() * 0.25);
        }
      }

      for (const c of cells) {
        const fade = fadeAt(c.x, c.y) * intro;
        if (fade <= 0.01) continue;
        hexPath(c.x, c.y, R - 1);
        if (c.e > 0.02) {
          ctx.fillStyle = `rgba(36, 135, 90, ${(0.24 * c.e * fade).toFixed(3)})`;
          ctx.fill();
        }
        ctx.lineWidth = 0.8 + c.e * 0.6;
        ctx.strokeStyle = `rgba(26, 99, 64, ${((0.13 + c.e * 0.55) * fade).toFixed(3)})`;
        ctx.stroke();
        // A strongly lit plate shows the small centre plate of the shell.
        if (c.e > 0.45) {
          hexPath(c.x, c.y, R * 0.42);
          ctx.fillStyle = `rgba(26, 99, 64, ${((c.e - 0.45) * 0.5 * fade).toFixed(3)})`;
          ctx.fill();
        }
        if (!reduce) c.e *= DECAY;
      }

      if (!reduce) raf = requestAnimationFrame(draw);
    };

    const onMove = (ev: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      pointer = { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
    };
    const onLeave = () => {
      pointer = null;
    };
    const onDown = (ev: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      rings.push({ x: ev.clientX - rect.left, y: ev.clientY - rect.top, t0: performance.now() });
      if (rings.length > 4) rings.shift();
    };

    layout();
    started = performance.now();
    raf = requestAnimationFrame(draw);

    const ro = new ResizeObserver(() => {
      layout();
      if (reduce) draw(performance.now());
    });
    ro.observe(canvas);
    window.addEventListener("pointermove", onMove, { passive: true });
    window.addEventListener("pointerdown", onDown, { passive: true });
    document.addEventListener("pointerleave", onLeave);
    window.addEventListener("blur", onLeave);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerdown", onDown);
      document.removeEventListener("pointerleave", onLeave);
      window.removeEventListener("blur", onLeave);
    };
  }, []);

  return <canvas ref={ref} className={`hexfield ${className}`.trim()} aria-hidden="true" />;
}
