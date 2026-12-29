/**
 * Spatial Quadtree Index for O(log N) Pointer Hit-Testing, Frustum Culling,
 * and Screen-Space LOD Label-Collision Culling (Graphiverse v3.0).
 */

export interface SpatialPoint {
  id: string;
  index: number;
  x: number;
  y: number;
  radius: number;
}

export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

class QuadNode {
  public points: SpatialPoint[] = [];
  public children: [QuadNode, QuadNode, QuadNode, QuadNode] | null = null;

  constructor(
    public readonly bounds: Rect,
    public readonly depth: number
  ) {}
}

const MAX_POINTS = 12;
const MAX_DEPTH = 10;

export class SpatialQuadtree {
  private root: QuadNode | null = null;

  public rebuild(points: SpatialPoint[]): void {
    if (points.length === 0) {
      this.root = null;
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }

    if (!Number.isFinite(minX)) {
      this.root = null;
      return;
    }

    const pad = 64;
    this.root = new QuadNode(
      { x0: minX - pad, y0: minY - pad, x1: maxX + pad, y1: maxY + pad },
      0
    );

    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      this.insert(this.root, p);
    }
  }

  private subdivide(node: QuadNode): void {
    const { x0, y0, x1, y1 } = node.bounds;
    const mx = (x0 + x1) * 0.5;
    const my = (y0 + y1) * 0.5;
    const d = node.depth + 1;

    node.children = [
      new QuadNode({ x0, y0, x1: mx, y1: my }, d),
      new QuadNode({ x0: mx, y0, x1, y1: my }, d),
      new QuadNode({ x0, y0: my, x1: mx, y1 }, d),
      new QuadNode({ x0: mx, y0: my, x1, y1 }, d)
    ];

    const existing = node.points;
    node.points = [];
    for (const p of existing) {
      this.insertIntoChild(node, p);
    }
  }

  private insertIntoChild(node: QuadNode, p: SpatialPoint): void {
    const mx = (node.bounds.x0 + node.bounds.x1) * 0.5;
    const my = (node.bounds.y0 + node.bounds.y1) * 0.5;
    const idx = (p.x >= mx ? 1 : 0) + (p.y >= my ? 2 : 0);
    this.insert(node.children![idx], p);
  }

  private insert(node: QuadNode, p: SpatialPoint): void {
    if (node.children) {
      this.insertIntoChild(node, p);
      return;
    }
    node.points.push(p);
    if (node.points.length > MAX_POINTS && node.depth < MAX_DEPTH) {
      this.subdivide(node);
    }
  }

  /** Returns all points intersecting the given world-space frustum rect. */
  public queryRange(rect: Rect, out: SpatialPoint[] = []): SpatialPoint[] {
    if (!this.root) return out;
    this.queryNode(this.root, rect, out);
    return out;
  }

  private queryNode(node: QuadNode, rect: Rect, out: SpatialPoint[]): void {
    const b = node.bounds;
    if (b.x1 < rect.x0 || b.x0 > rect.x1 || b.y1 < rect.y0 || b.y0 > rect.y1) return;

    if (node.children) {
      this.queryNode(node.children[0], rect, out);
      this.queryNode(node.children[1], rect, out);
      this.queryNode(node.children[2], rect, out);
      this.queryNode(node.children[3], rect, out);
      return;
    }

    for (let i = 0; i < node.points.length; i++) {
      const p = node.points[i];
      if (
        p.x + p.radius >= rect.x0 &&
        p.x - p.radius <= rect.x1 &&
        p.y + p.radius >= rect.y0 &&
        p.y - p.radius <= rect.y1
      ) {
        out.push(p);
      }
    }
  }

  /** Finds the nearest point to (wx, wy) within maxRadius using O(log N) range query. */
  public findNearest(wx: number, wy: number, maxRadius: number): SpatialPoint | null {
    if (!this.root || !Number.isFinite(wx) || !Number.isFinite(wy)) return null;
    const safeR = Math.max(1, maxRadius);
    const candidates = this.queryRange({
      x0: wx - safeR,
      y0: wy - safeR,
      x1: wx + safeR,
      y1: wy + safeR
    });

    let best: SpatialPoint | null = null;
    let bestDistSq = safeR * safeR;
    for (let i = 0; i < candidates.length; i++) {
      const p = candidates[i];
      const dx = p.x - wx;
      const dy = p.y - wy;
      const hitRadius = Math.max(safeR, p.radius + 4);
      const dSq = dx * dx + dy * dy;
      if (dSq <= hitRadius * hitRadius && dSq < bestDistSq) {
        bestDistSq = dSq;
        best = p;
      }
    }
    return best;
  }
}

export interface LabelBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  priority: number;
}

/**
 * Greedy screen-space AABB label-collision culling for crisp readability at any zoom level.
 * Higher-priority labels (selected, focused, epicenter, higher strength) always win collisions.
 */
export function cullCollidingLabels(boxes: LabelBox[], maxVisible = 120): LabelBox[] {
  if (boxes.length === 0) return [];
  const sorted = [...boxes].sort((a, b) => b.priority - a.priority);
  const accepted: LabelBox[] = [];
  const pad = 4;

  for (let i = 0; i < sorted.length && accepted.length < maxVisible; i++) {
    const candidate = sorted[i];
    let collides = false;
    for (let j = 0; j < accepted.length; j++) {
      const other = accepted[j];
      if (
        candidate.x < other.x + other.w + pad &&
        candidate.x + candidate.w + pad > other.x &&
        candidate.y < other.y + other.h + pad &&
        candidate.y + candidate.h + pad > other.y
      ) {
        collides = true;
        break;
      }
    }
    if (!collides) accepted.push(candidate);
  }

  return accepted;
}
