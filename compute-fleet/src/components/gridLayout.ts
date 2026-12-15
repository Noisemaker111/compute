// Pure spatial square-grid allocator and exact SVG orthogonal contour builder for live server capacity blocks.

export type GridGroupKind = "running" | "starting" | "system" | "held";

export interface GridGroupInput {
  id: string;
  kind: GridGroupKind;
  units: number;
  label: string;
  jobId?: string;
  /** Project color (`#RRGGBB`) for running/starting job blocks; kinds without one use their default style. */
  color?: string;
  /** Project name the block belongs to, for the inline legend. */
  project?: string;
}

export interface GridCell {
  index: number;
  row: number;
  col: number;
  groupId: string | null;
  kind: GridGroupKind | "free";
}

export interface PlacedGridGroup {
  id: string;
  kind: GridGroupKind;
  label: string;
  jobId?: string;
  color?: string;
  project?: string;
  units: number;
  cells: Array<{ row: number; col: number }>;
  contourPath: string;
  bbox: { x: number; y: number; w: number; h: number };
}

export interface GridLayoutResult {
  cols: number;
  rows: number;
  width: number;
  height: number;
  cellSize: number;
  gap: number;
  pad: number;
  cells: GridCell[];
  groups: PlacedGridGroup[];
}

export function chooseGridCols(totalUnits: number, maxCols?: number): number {
  const n = Math.max(1, Math.round(totalUnits));
  let cols: number;
  if (n <= 6) cols = n;
  else if (n <= 10) cols = 5;
  else if (n <= 12) cols = 6;
  else if (n <= 14) cols = 7;
  else if (n <= 32) cols = 8;
  else if (n <= 50) cols = 10;
  else cols = 12;
  return maxCols ? Math.min(cols, maxCols) : cols;
}

function findBestRectangle(
  count: number,
  rows: number,
  cols: number,
  occupied: Set<string>,
  valid: Set<string>,
  alignRight: boolean,
): Array<{ row: number; col: number }> | null {
  if (count <= 0) return [];
  const candidates: Array<{ w: number; h: number; score: number }> = [];
  for (let h = 1; h <= rows; h++) {
    if (count % h !== 0) continue;
    const w = count / h;
    if (w > cols) continue;
    // Prefer compact, sketch-like rectangles (e.g. 2x3, 2x2, 4x3) over thin 1-row strips when multi-row fits.
    const aspectPenalty = Math.abs(w - h);
    const fullColBonus = h === rows ? -0.6 : 0;
    candidates.push({ w, h, score: aspectPenalty + fullColBonus });
  }
  candidates.sort((a, b) => a.score - b.score);

  for (const { w, h } of candidates) {
    const colOrder: number[] = [];
    if (alignRight) {
      for (let c = cols - w; c >= 0; c--) colOrder.push(c);
    } else {
      for (let c = 0; c <= cols - w; c++) colOrder.push(c);
    }
    for (const c0 of colOrder) {
      for (let r0 = 0; r0 <= rows - h; r0++) {
        let ok = true;
        const cells: Array<{ row: number; col: number }> = [];
        for (let r = r0; r < r0 + h && ok; r++) {
          for (let c = c0; c < c0 + w; c++) {
            const key = `${r},${c}`;
            if (!valid.has(key) || occupied.has(key)) {
              ok = false;
              break;
            }
            cells.push({ row: r, col: c });
          }
        }
        if (ok) return cells;
      }
    }
  }
  return null;
}

function packContiguousFallback(
  count: number,
  rows: number,
  cols: number,
  occupied: Set<string>,
  valid: Set<string>,
  alignRight: boolean,
): Array<{ row: number; col: number }> {
  const picked: Array<{ row: number; col: number }> = [];
  const colOrder: number[] = [];
  if (alignRight) {
    for (let c = cols - 1; c >= 0; c--) colOrder.push(c);
  } else {
    for (let c = 0; c < cols; c++) colOrder.push(c);
  }
  for (const c of colOrder) {
    for (let r = 0; r < rows; r++) {
      if (picked.length >= count) return picked;
      const key = `${r},${c}`;
      if (!valid.has(key) || occupied.has(key)) continue;
      picked.push({ row: r, col: c });
    }
  }
  return picked;
}

type Dir = "E" | "S" | "W" | "N";

interface DirectedEdge {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  dir: Dir;
}

function inwardNormal(dir: Dir): { x: number; y: number } {
  switch (dir) {
    case "E":
      return { x: 0, y: 1 };
    case "S":
      return { x: -1, y: 0 };
    case "W":
      return { x: 0, y: -1 };
    case "N":
      return { x: 1, y: 0 };
  }
}

const RIGHT_TURN_ORDER: Record<Dir, Dir[]> = {
  E: ["S", "E", "N", "W"],
  S: ["W", "S", "E", "N"],
  W: ["N", "W", "S", "E"],
  N: ["E", "N", "W", "S"],
};

/**
 * Builds a smooth rounded SVG contour wrapping an arbitrary set of grid cells.
 * Adjacent cells in the same group merge into one continuous outline; adjacent groups stay cleanly separated.
 */
export function buildGroupContourPath(
  cells: Array<{ row: number; col: number }>,
  opts: { cellSize: number; gap: number; pad: number; inset?: number; radius?: number },
): { path: string; bbox: { x: number; y: number; w: number; h: number } } {
  if (cells.length === 0) {
    return { path: "", bbox: { x: 0, y: 0, w: 0, h: 0 } };
  }

  const { cellSize, gap, pad } = opts;
  const inset = opts.inset ?? 1.25;
  const radius = opts.radius ?? 6.5;
  const step = cellSize + gap;
  const set = new Set(cells.map((c) => `${c.row},${c.col}`));

  const edges: DirectedEdge[] = [];
  for (const { row, col } of cells) {
    if (!set.has(`${row - 1},${col}`)) edges.push({ x1: col, y1: row, x2: col + 1, y2: row, dir: "E" });
    if (!set.has(`${row},${col + 1}`)) edges.push({ x1: col + 1, y1: row, x2: col + 1, y2: row + 1, dir: "S" });
    if (!set.has(`${row + 1},${col}`)) edges.push({ x1: col + 1, y1: row + 1, x2: col, y2: row + 1, dir: "W" });
    if (!set.has(`${row},${col - 1}`)) edges.push({ x1: col, y1: row + 1, x2: col, y2: row, dir: "N" });
  }

  const outMap = new Map<string, DirectedEdge[]>();
  for (const e of edges) {
    const key = `${e.x1},${e.y1}`;
    const list = outMap.get(key) ?? [];
    list.push(e);
    outMap.set(key, list);
  }

  const used = new Set<DirectedEdge>();
  const pathParts: string[] = [];

  for (const startEdge of edges) {
    if (used.has(startEdge)) continue;
    const cycle: DirectedEdge[] = [];
    let cur: DirectedEdge | undefined = startEdge;
    let safety = edges.length + 2;
    while (cur && !used.has(cur) && safety-- > 0) {
      const edge: DirectedEdge = cur;
      used.add(edge);
      cycle.push(edge);
      const nextKey = `${edge.x2},${edge.y2}`;
      const options = (outMap.get(nextKey) ?? []).filter((e) => !used.has(e));
      if (options.length === 0) break;
      if (options.length === 1) {
        cur = options[0];
      } else {
        const pref = RIGHT_TURN_ORDER[edge.dir];
        options.sort((a, b) => pref.indexOf(a.dir) - pref.indexOf(b.dir));
        cur = options[0];
      }
    }
    if (cycle.length < 4) continue;

    // Extract corners only where direction changes
    const corners: Array<{ x: number; y: number }> = [];
    for (let i = 0; i < cycle.length; i++) {
      const prev = cycle[(i - 1 + cycle.length) % cycle.length];
      const next = cycle[i];
      if (prev.dir === next.dir) continue;
      const nIn = inwardNormal(prev.dir);
      const nOut = inwardNormal(next.dir);
      const px = pad + next.x1 * step - gap / 2 + (nIn.x + nOut.x) * inset;
      const py = pad + next.y1 * step - gap / 2 + (nIn.y + nOut.y) * inset;
      corners.push({ x: px, y: py });
    }
    if (corners.length < 4) continue;

    // Emit rounded orthogonal polygon path
    const cmds: string[] = [];
    for (let i = 0; i < corners.length; i++) {
      const pPrev = corners[(i - 1 + corners.length) % corners.length];
      const pCur = corners[i];
      const pNext = corners[(i + 1) % corners.length];

      const vx1 = pCur.x - pPrev.x;
      const vy1 = pCur.y - pPrev.y;
      const len1 = Math.hypot(vx1, vy1);

      const vx2 = pNext.x - pCur.x;
      const vy2 = pNext.y - pCur.y;
      const len2 = Math.hypot(vx2, vy2);

      const r = Math.min(radius, len1 / 2, len2 / 2);
      const bx = pCur.x - (vx1 / Math.max(1e-6, len1)) * r;
      const by = pCur.y - (vy1 / Math.max(1e-6, len1)) * r;
      const ax = pCur.x + (vx2 / Math.max(1e-6, len2)) * r;
      const ay = pCur.y + (vy2 / Math.max(1e-6, len2)) * r;

      if (i === 0) cmds.push(`M ${bx.toFixed(2)} ${by.toFixed(2)}`);
      else cmds.push(`L ${bx.toFixed(2)} ${by.toFixed(2)}`);
      cmds.push(`Q ${pCur.x.toFixed(2)} ${pCur.y.toFixed(2)} ${ax.toFixed(2)} ${ay.toFixed(2)}`);
    }
    cmds.push("Z");
    pathParts.push(cmds.join(" "));
  }

  let minC = Infinity;
  let maxC = -Infinity;
  let minR = Infinity;
  let maxR = -Infinity;
  for (const { row, col } of cells) {
    if (col < minC) minC = col;
    if (col > maxC) maxC = col;
    if (row < minR) minR = row;
    if (row > maxR) maxR = row;
  }

  return {
    path: pathParts.join(" "),
    bbox: {
      x: pad + minC * step - gap / 2 + inset,
      y: pad + minR * step - gap / 2 + inset,
      w: (maxC - minC + 1) * step - inset * 2,
      h: (maxR - minR + 1) * step - inset * 2,
    },
  };
}

export function buildGridLayout(args: {
  totalUnits: number;
  groups: GridGroupInput[];
  cols?: number;
  cellSize?: number;
  gap?: number;
  pad?: number;
}): GridLayoutResult {
  const totalUnits = Math.max(1, Math.round(args.totalUnits));
  const cols = args.cols ?? chooseGridCols(totalUnits);
  const rows = Math.ceil(totalUnits / cols);
  const cellSize = args.cellSize ?? 32;
  const gap = args.gap ?? 9;
  const pad = args.pad ?? 8;

  const valid = new Set<string>();
  const cells: GridCell[] = [];
  for (let i = 0; i < totalUnits; i++) {
    const row = Math.floor(i / cols);
    const col = i % cols;
    valid.add(`${row},${col}`);
    cells.push({ index: i, row, col, groupId: null, kind: "free" });
  }

  const occupied = new Set<string>();
  const cellByCoord = new Map(cells.map((c) => [`${c.row},${c.col}`, c]));

  // Place "held" groups aligned to the right first, then active running/starting/system groups on the left.
  const heldGroups = args.groups.filter((g) => g.kind === "held" && g.units > 0);
  const activeGroups = args.groups.filter((g) => g.kind !== "held" && g.units > 0);
  const ordered = [...heldGroups, ...activeGroups];

  const placed: PlacedGridGroup[] = [];
  let remainingCapacity = totalUnits;

  for (const g of ordered) {
    const want = Math.min(remainingCapacity, Math.max(0, Math.round(g.units)));
    if (want <= 0) continue;
    const alignRight = g.kind === "held";
    const chosen =
      findBestRectangle(want, rows, cols, occupied, valid, alignRight) ??
      packContiguousFallback(want, rows, cols, occupied, valid, alignRight);

    if (chosen.length === 0) continue;
    remainingCapacity -= chosen.length;

    for (const { row, col } of chosen) {
      const key = `${row},${col}`;
      occupied.add(key);
      const cell = cellByCoord.get(key);
      if (cell) {
        cell.groupId = g.id;
        cell.kind = g.kind;
      }
    }

    const { path, bbox } = buildGroupContourPath(chosen, { cellSize, gap, pad });
    placed.push({
      id: g.id,
      kind: g.kind,
      label: g.label,
      jobId: g.jobId,
      color: g.color,
      project: g.project,
      units: chosen.length,
      cells: chosen,
      contourPath: path,
      bbox,
    });
  }

  const width = pad * 2 + cols * cellSize + Math.max(0, cols - 1) * gap;
  const height = pad * 2 + rows * cellSize + Math.max(0, rows - 1) * gap;

  return { cols, rows, width, height, cellSize, gap, pad, cells, groups: placed };
}
