// Zero-lag 1:1 GB storage matrix rendered onto a single DPR-aware <canvas> (1 DOM node instead of thousands of SVG nodes).
// Uses only totalGb + freeGb (0 extra wire bytes), exact equal-width full rows via chooseStorageGrid,
// integer pixel snapping for razor-sharp 0px square edges, and O(1) coordinate hover lookup.

import { memo, useEffect, useMemo, useRef, useState } from "react";
import { formatNumber } from "../format";
import { chooseStorageGrid, DISK_CRITICAL_COLOR, DISK_LOW_COLOR, DISK_OK_COLOR } from "./resourceBlocks";

export interface StorageCanvasMatrixProps {
  totalGb: number;
  freeGb: number;
  offline: boolean;
  health: "ok" | "low" | "critical";
  ariaLabel: string;
  footerLeft: string;
  swatchColor: string;
}

interface HoveredGbCell {
  index: number; // 1-based GB index
  state: "used" | "partial" | "free";
  partialPct?: number;
}

/** Computes responsive CSS height & gap for a storage matrix so 1-GB cells stay square and razor sharp. */
function storageLayoutMetrics(cssWidth: number, cols: number, rows: number) {
  const safeW = Math.max(160, Math.floor(cssWidth));
  const gapCss = cols >= 56 ? 1 : cols >= 30 ? 1.5 : 2;
  const idealCell = (safeW - Math.max(0, cols - 1) * gapCss) / Math.max(1, cols);
  // Clamp cell height so 64 GB doesn't bloat tall and 1,863 GB (~81x23) stays crisp and scannable.
  const cellH = Math.max(3.5, Math.min(12, Math.floor(idealCell * 2) / 2));
  const totalH = Math.ceil(rows * cellH + Math.max(0, rows - 1) * gapCss);
  return { safeW, gapCss, cellH, totalH };
}

export const StorageCanvasMatrix = memo(function StorageCanvasMatrix({
  totalGb,
  freeGb,
  offline,
  health,
  ariaLabel,
  footerLeft,
  swatchColor,
}: StorageCanvasMatrixProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [cssWidth, setCssWidth] = useState(560);
  const [hovered, setHovered] = useState<HoveredGbCell | null>(null);

  const totalSquares = Math.max(1, Math.round(Number.isFinite(totalGb) ? totalGb : 1));
  const grid = useMemo(() => chooseStorageGrid(totalSquares), [totalSquares]);

  // Precompute prefix row start indices for O(1) hover lookup.
  const rowStarts = useMemo(() => {
    const starts = new Array<number>(grid.rows);
    let acc = 0;
    for (let r = 0; r < grid.rows; r++) {
      starts[r] = acc;
      acc += grid.rowCounts[r];
    }
    return starts;
  }, [grid]);

  const layout = useMemo(
    () => storageLayoutMetrics(cssWidth, grid.cols, grid.rows),
    [cssWidth, grid.cols, grid.rows],
  );

  // Track container width via ResizeObserver (rAF-throttled, updates only when pixel width actually changes).
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    let rafId: number | null = null;
    const measure = () => {
      const next = Math.floor(el.getBoundingClientRect().width);
      if (next >= 120) {
        setCssWidth((cur) => (cur === next ? cur : next));
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (rafId != null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(measure);
    });
    ro.observe(el);
    return () => {
      if (rafId != null) cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, []);

  // Batched DPR-aware canvas draw (< 1 ms for 2,000+ 1-GB squares).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) return;

    const t0 = performance.now();
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    const W = Math.max(1, Math.floor(layout.safeW * dpr));
    const H = Math.max(1, Math.floor(layout.totalH * dpr));
    if (canvas.width !== W) canvas.width = W;
    if (canvas.height !== H) canvas.height = H;

    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, W, H);

    const g = Math.max(1, Math.round(layout.gapCss * dpr));
    const usedColor =
      health === "critical" ? DISK_CRITICAL_COLOR : health === "low" ? DISK_LOW_COLOR : DISK_OK_COLOR;
    const freeBorder = offline ? "#e1e4eb" : "#cbd1dc";
    const freeInner = offline ? "#f6f7f9" : "#ffffff";

    const clampedFree = Math.min(totalGb, Math.max(0, freeGb));
    const usedExact = offline ? 0 : Math.max(0, Math.min(totalSquares, totalGb - clampedFree));
    const fullUsed = Math.floor(usedExact);
    const partialFrac = usedExact - fullUsed;
    const hasPartial = !offline && partialFrac > 0.005 && fullUsed < totalSquares;
    const borderPx = Math.max(1, Math.round(dpr * 0.75));

    // Precompute vertical row bounds snapped to integer device pixels so every row is razor sharp.
    const rowY0 = new Int32Array(grid.rows);
    const rowH = new Int32Array(grid.rows);
    for (let r = 0; r < grid.rows; r++) {
      const y0 = Math.floor((r * (H + g)) / grid.rows);
      const y1 = Math.floor(((r + 1) * (H + g)) / grid.rows) - g;
      rowY0[r] = y0;
      rowH[r] = Math.max(1, y1 - y0);
    }

    // Pass 1: All fully used 1-GB squares in one fillStyle pass.
    if (fullUsed > 0) {
      ctx.fillStyle = usedColor;
      let idx = 0;
      for (let r = 0; r < grid.rows && idx < fullUsed; r++) {
        const rc = grid.rowCounts[r];
        const y = rowY0[r];
        const h = rowH[r];
        const limit = Math.min(rc, fullUsed - idx);
        for (let c = 0; c < limit; c++) {
          const x0 = Math.floor((c * (W + g)) / rc);
          const x1 = Math.floor(((c + 1) * (W + g)) / rc) - g;
          ctx.fillRect(x0, y, Math.max(1, x1 - x0), h);
        }
        idx += limit;
      }
    }

    // Pass 2: All free squares (and the partial square's outer shell) — outer border pass + inner white pass.
    if (fullUsed < totalSquares) {
      ctx.fillStyle = freeBorder;
      for (let r = 0; r < grid.rows; r++) {
        const start = rowStarts[r];
        const rc = grid.rowCounts[r];
        if (start + rc <= fullUsed) continue;
        const cStart = Math.max(0, fullUsed - start);
        const y = rowY0[r];
        const h = rowH[r];
        for (let c = cStart; c < rc; c++) {
          const x0 = Math.floor((c * (W + g)) / rc);
          const x1 = Math.floor(((c + 1) * (W + g)) / rc) - g;
          ctx.fillRect(x0, y, Math.max(1, x1 - x0), h);
        }
      }

      ctx.fillStyle = freeInner;
      for (let r = 0; r < grid.rows; r++) {
        const start = rowStarts[r];
        const rc = grid.rowCounts[r];
        if (start + rc <= fullUsed) continue;
        const cStart = Math.max(0, fullUsed - start);
        const y = rowY0[r] + borderPx;
        const h = rowH[r] - borderPx * 2;
        if (h <= 0) continue;
        for (let c = cStart; c < rc; c++) {
          const x0 = Math.floor((c * (W + g)) / rc) + borderPx;
          const x1 = Math.floor(((c + 1) * (W + g)) / rc) - g - borderPx;
          const w = x1 - x0;
          if (w > 0) ctx.fillRect(x0, y, w, h);
        }
      }
    }

    // Pass 3: Single fractional partial-GB square filled cleanly bottom-up.
    if (hasPartial) {
      let pr = grid.rows - 1;
      for (let r = 0; r < grid.rows; r++) {
        if (fullUsed < rowStarts[r] + grid.rowCounts[r]) {
          pr = r;
          break;
        }
      }
      const rc = grid.rowCounts[pr];
      const pc = fullUsed - rowStarts[pr];
      const x0 = Math.floor((pc * (W + g)) / rc);
      const x1 = Math.floor(((pc + 1) * (W + g)) / rc) - g;
      const y = rowY0[pr];
      const h = rowH[pr];
      const fillH = Math.max(1, Math.round(h * partialFrac));
      ctx.fillStyle = usedColor;
      ctx.fillRect(x0, y + h - fillH, Math.max(1, x1 - x0), fillH);
    }

    const paintMs = performance.now() - t0;
    canvas.dataset.paintMs = paintMs.toFixed(2);
  }, [totalGb, freeGb, offline, health, totalSquares, grid, rowStarts, layout]);

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const rx = Math.max(0, Math.min(0.999999, (e.clientX - rect.left) / rect.width));
    const ry = Math.max(0, Math.min(0.999999, (e.clientY - rect.top) / rect.height));
    const row = Math.min(grid.rows - 1, Math.floor(ry * grid.rows));
    const rc = grid.rowCounts[row];
    const col = Math.min(rc - 1, Math.floor(rx * rc));
    const idx0 = rowStarts[row] + col;
    const clampedFree = Math.min(totalGb, Math.max(0, freeGb));
    const usedExact = offline ? 0 : Math.max(0, Math.min(totalSquares, totalGb - clampedFree));
    const fullUsed = Math.floor(usedExact);
    const partialFrac = usedExact - fullUsed;
    const next: HoveredGbCell =
      idx0 < fullUsed
        ? { index: idx0 + 1, state: "used" }
        : idx0 === fullUsed && partialFrac > 0.005
          ? { index: idx0 + 1, state: "partial", partialPct: Math.round(partialFrac * 100) }
          : { index: idx0 + 1, state: "free" };
    setHovered((cur) => (cur && cur.index === next.index && cur.state === next.state ? cur : next));
  };

  return (
    <div ref={wrapRef} className="w-full min-w-0">
      <canvas
        ref={canvasRef}
        data-testid="storage-canvas"
        data-gb-count={totalSquares}
        data-row-count={grid.rows}
        data-cols={grid.cols}
        data-equal-rows="true"
        data-paint-ms="0.00"
        role="img"
        aria-label={ariaLabel}
        style={{ width: "100%", height: `${layout.totalH}px` }}
        className="block select-none cursor-crosshair rounded-none"
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setHovered(null)}
      />
      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-[11px] font-mono tabular-nums">
        <span className="inline-flex items-center gap-1.5 text-[#353942]">
          <span className="inline-block w-2 h-2 rounded-none shrink-0" style={{ background: swatchColor }} />
          {hovered ? (
            <span>
              GB #{formatNumber(hovered.index, 0)} / {formatNumber(totalSquares, 0)} ·{" "}
              {hovered.state === "used"
                ? "Used"
                : hovered.state === "partial"
                  ? `${hovered.partialPct}% used`
                  : "Free"}
            </span>
          ) : (
            <span>{footerLeft}</span>
          )}
        </span>
        <span className="text-[10px] text-[#585e6c] shrink-0">
          1 sq = 1 GB · {formatNumber(totalSquares, 0)} sq ({grid.cols}×{grid.rows})
        </span>
      </div>
    </div>
  );
});
