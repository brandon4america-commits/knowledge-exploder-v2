/**
 * Deterministic Barnes-Hut Quadtree O(N log N) Force Solver
 * Shared by both the Web Worker physics thread and the bounded local recovery stepper.
 * Enforces strict finite guards for isolated nodes, self-loops, zero mass, and overlapping points.
 */

export const PHYSICS_STRIDE = 8; // [x, y, vx, vy, fx, fy, mass, group]
const MAX_TREE_DEPTH = 18;
const MIN_DISTANCE_SQ = 36; // 6px softening radius
const MAX_VELOCITY = 28;
const MAX_COORD = 1e5;
const EPS = 1e-6;

interface BHNode {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  mass: number;
  cx: number;
  cy: number;
  bodyIdx: number; // -1 if empty or internal
  children: [BHNode | null, BHNode | null, BHNode | null, BHNode | null] | null;
}

export interface SolverStepOptions {
  positions: Float32Array;
  nodeCount: number;
  linkIndices: Int32Array | null;
  linkParams: Float32Array | null;
  linkCount: number;
  width: number;
  height: number;
  repulsion?: number;
  friction?: number;
  centerStrength?: number;
  theta?: number;
}

export interface SolverStepResult {
  finiteGuardPassed: boolean;
  sanitizedCount: number;
}

function createBHNode(x0: number, y0: number, x1: number, y1: number): BHNode {
  return {
    x0,
    y0,
    x1,
    y1,
    mass: 0,
    cx: 0,
    cy: 0,
    bodyIdx: -1,
    children: null
  };
}

function insertBody(
  root: BHNode,
  idx: number,
  x: number,
  y: number,
  mass: number,
  depth: number
): void {
  const safeMass = Number.isFinite(mass) && mass > EPS ? mass : 1.0;

  if (root.bodyIdx === -1 && root.children === null) {
    root.bodyIdx = idx;
    root.mass = safeMass;
    root.cx = x;
    root.cy = y;
    return;
  }

  // Update center of mass incrementally
  const totalMass = root.mass + safeMass;
  if (totalMass > EPS) {
    root.cx = (root.cx * root.mass + x * safeMass) / totalMass;
    root.cy = (root.cy * root.mass + y * safeMass) / totalMass;
    root.mass = totalMass;
  }

  if (depth >= MAX_TREE_DEPTH) {
    // At max depth (coincident bodies), aggregate mass without splitting infinitely
    return;
  }

  const mx = (root.x0 + root.x1) * 0.5;
  const my = (root.y0 + root.y1) * 0.5;

  if (root.children === null) {
    root.children = [null, null, null, null];
    const oldIdx = root.bodyIdx;
    root.bodyIdx = -1;
    if (oldIdx >= 0) {
      const qOld = (root.cx >= mx ? 1 : 0) + (root.cy >= my ? 2 : 0);
      if (!root.children[qOld]) {
        const nx0 = qOld & 1 ? mx : root.x0;
        const nx1 = qOld & 1 ? root.x1 : mx;
        const ny0 = qOld & 2 ? my : root.y0;
        const ny1 = qOld & 2 ? root.y1 : my;
        root.children[qOld] = createBHNode(nx0, ny0, nx1, ny1);
      }
      insertBody(root.children[qOld]!, oldIdx, root.cx, root.cy, Math.max(EPS, root.mass - safeMass), depth + 1);
    }
  }

  const q = (x >= mx ? 1 : 0) + (y >= my ? 2 : 0);
  if (!root.children[q]) {
    const nx0 = q & 1 ? mx : root.x0;
    const nx1 = q & 1 ? root.x1 : mx;
    const ny0 = q & 2 ? my : root.y0;
    const ny1 = q & 2 ? root.y1 : my;
    root.children[q] = createBHNode(nx0, ny0, nx1, ny1);
  }
  insertBody(root.children[q]!, idx, x, y, safeMass, depth + 1);
}

function accumulateRepulsion(
  node: BHNode,
  bodyIdx: number,
  bx: number,
  by: number,
  repulsion: number,
  thetaSq: number,
  outForce: Float64Array
): void {
  if (node.mass <= EPS) return;
  if (node.bodyIdx === bodyIdx && node.children === null) return;

  let dx = node.cx - bx;
  let dy = node.cy - by;
  let distSq = dx * dx + dy * dy;

  // Deterministic tie-breaker when bodies overlap completely (zero Math.random)
  if (distSq < EPS) {
    const angle = ((bodyIdx * 2654435761) >>> 0) % 360 * (Math.PI / 180);
    dx = Math.cos(angle) * 2.0;
    dy = Math.sin(angle) * 2.0;
    distSq = 4.0;
  }

  const width = node.x1 - node.x0;
  const isLeaf = node.children === null;

  if (isLeaf || (width * width) / distSq < thetaSq) {
    const softenedSq = Math.max(MIN_DISTANCE_SQ, distSq);
    const dist = Math.sqrt(softenedSq);
    const mag = (repulsion * Math.min(node.mass, 64)) / softenedSq;
    outForce[0] += (dx / dist) * mag;
    outForce[1] += (dy / dist) * mag;
    return;
  }

  const ch = node.children!;
  if (ch[0]) accumulateRepulsion(ch[0], bodyIdx, bx, by, repulsion, thetaSq, outForce);
  if (ch[1]) accumulateRepulsion(ch[1], bodyIdx, bx, by, repulsion, thetaSq, outForce);
  if (ch[2]) accumulateRepulsion(ch[2], bodyIdx, bx, by, repulsion, thetaSq, outForce);
  if (ch[3]) accumulateRepulsion(ch[3], bodyIdx, bx, by, repulsion, thetaSq, outForce);
}

/**
 * Executes a single Barnes-Hut force-directed physics tick directly in-place on Float32Array.
 */
export function stepBarnesHutPhysics(opts: SolverStepOptions): SolverStepResult {
  const {
    positions,
    nodeCount,
    linkIndices,
    linkParams,
    linkCount,
    width,
    height,
    repulsion = -520,
    friction = 0.88,
    centerStrength = 0.04,
    theta = 0.78
  } = opts;

  if (nodeCount <= 0 || positions.length < nodeCount * PHYSICS_STRIDE) {
    return { finiteGuardPassed: true, sanitizedCount: 0 };
  }

  const safeW = Number.isFinite(width) && width > 1 ? width : 1200;
  const safeH = Number.isFinite(height) && height > 1 ? height : 800;
  const cx = safeW * 0.5;
  const cy = safeH * 0.5;
  const safeFriction = Number.isFinite(friction) ? Math.max(0.1, Math.min(0.99, friction)) : 0.88;
  const safeRepulsion = Number.isFinite(repulsion) ? repulsion : -520;
  const safeCenter = Number.isFinite(centerStrength) ? Math.max(0, Math.min(0.5, centerStrength)) : 0.04;
  const thetaSq = theta * theta;

  let sanitizedCount = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  // 1. Finite guard, bounding box scan & gentle centering (keeps isolated nodes & disconnected components stable)
  for (let i = 0; i < nodeCount; i++) {
    const off = i * PHYSICS_STRIDE;
    if (!Number.isFinite(positions[off])) {
      positions[off] = cx;
      sanitizedCount++;
    }
    if (!Number.isFinite(positions[off + 1])) {
      positions[off + 1] = cy;
      sanitizedCount++;
    }
    if (!Number.isFinite(positions[off + 2])) {
      positions[off + 2] = 0;
      sanitizedCount++;
    }
    if (!Number.isFinite(positions[off + 3])) {
      positions[off + 3] = 0;
      sanitizedCount++;
    }
    if (!Number.isFinite(positions[off + 6]) || positions[off + 6] <= EPS) {
      positions[off + 6] = 1.0;
    }

    const x = positions[off];
    const y = positions[off + 1];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;

    const fx = positions[off + 4];
    const fy = positions[off + 5];
    if (!Number.isNaN(fx) && !Number.isNaN(fy) && Number.isFinite(fx) && Number.isFinite(fy)) {
      positions[off] = fx;
      positions[off + 1] = fy;
      positions[off + 2] = 0;
      positions[off + 3] = 0;
      continue;
    }

    positions[off + 2] += (cx - x) * safeCenter * 0.1;
    positions[off + 3] += (cy - y) * safeCenter * 0.1;
  }

  // 2. Build Barnes-Hut Quadtree
  if (!Number.isFinite(minX) || !Number.isFinite(maxX)) {
    minX = 0;
    maxX = safeW;
    minY = 0;
    maxY = safeH;
  }
  const span = Math.max(100, maxX - minX, maxY - minY) + 40;
  const root = createBHNode(minX - 20, minY - 20, minX - 20 + span, minY - 20 + span);

  for (let i = 0; i < nodeCount; i++) {
    const off = i * PHYSICS_STRIDE;
    insertBody(root, i, positions[off], positions[off + 1], positions[off + 6], 0);
  }

  // 3. Evaluate O(N log N) repulsion
  const forceBuf = new Float64Array(2);
  for (let i = 0; i < nodeCount; i++) {
    const off = i * PHYSICS_STRIDE;
    const fx = positions[off + 4];
    const fy = positions[off + 5];
    if (!Number.isNaN(fx) && !Number.isNaN(fy) && Number.isFinite(fx) && Number.isFinite(fy)) {
      continue;
    }
    forceBuf[0] = 0;
    forceBuf[1] = 0;
    accumulateRepulsion(root, i, positions[off], positions[off + 1], safeRepulsion, thetaSq, forceBuf);
    const invMass = 1.0 / Math.max(0.25, positions[off + 6]);
    positions[off + 2] += forceBuf[0] * invMass;
    positions[off + 3] += forceBuf[1] * invMass;
  }

  // 4. Hooke Spring Link Attraction (guards self-loops, out-of-range indices, zero distance)
  if (linkIndices && linkParams && linkCount > 0) {
    const safeLinkCount = Math.min(linkCount, Math.floor(linkIndices.length / 2), Math.floor(linkParams.length / 2));
    for (let l = 0; l < safeLinkCount; l++) {
      const srcIdx = linkIndices[l * 2];
      const tgtIdx = linkIndices[l * 2 + 1];
      if (
        srcIdx < 0 ||
        srcIdx >= nodeCount ||
        tgtIdx < 0 ||
        tgtIdx >= nodeCount ||
        srcIdx === tgtIdx
      ) {
        continue;
      }

      const offA = srcIdx * PHYSICS_STRIDE;
      const offB = tgtIdx * PHYSICS_STRIDE;
      const rawDesired = linkParams[l * 2];
      const rawStrength = linkParams[l * 2 + 1];
      const desiredDist = Number.isFinite(rawDesired) && rawDesired > 1 ? rawDesired : 140;
      const strength = Number.isFinite(rawStrength) && rawStrength > 0 ? Math.min(2.0, rawStrength) : 0.6;

      const dx = positions[offB] - positions[offA];
      const dy = positions[offB + 1] - positions[offA + 1];
      const currentDist = Math.hypot(dx, dy);
      if (!Number.isFinite(currentDist) || currentDist < EPS) continue;

      const springForce = (currentDist - desiredDist) * strength * 0.08;
      const nx = dx / currentDist;
      const ny = dy / currentDist;

      positions[offA + 2] += nx * springForce;
      positions[offA + 3] += ny * springForce;
      positions[offB + 2] -= nx * springForce;
      positions[offB + 3] -= ny * springForce;
    }
  }

  // 5. Integrate, damp, cap velocity, and enforce finite/coord bounds
  for (let i = 0; i < nodeCount; i++) {
    const off = i * PHYSICS_STRIDE;
    const fx = positions[off + 4];
    const fy = positions[off + 5];
    if (!Number.isNaN(fx) && !Number.isNaN(fy) && Number.isFinite(fx) && Number.isFinite(fy)) {
      positions[off] = fx;
      positions[off + 1] = fy;
      continue;
    }

    let vx = positions[off + 2] * safeFriction;
    let vy = positions[off + 3] * safeFriction;

    const v = Math.hypot(vx, vy);
    if (!Number.isFinite(v)) {
      vx = 0;
      vy = 0;
      sanitizedCount++;
    } else if (v > MAX_VELOCITY) {
      const scale = MAX_VELOCITY / v;
      vx *= scale;
      vy *= scale;
    }

    let nx = positions[off] + vx;
    let ny = positions[off + 1] + vy;
    if (!Number.isFinite(nx) || Math.abs(nx) > MAX_COORD) {
      nx = cx;
      vx = 0;
      sanitizedCount++;
    }
    if (!Number.isFinite(ny) || Math.abs(ny) > MAX_COORD) {
      ny = cy;
      vy = 0;
      sanitizedCount++;
    }

    positions[off] = nx;
    positions[off + 1] = ny;
    positions[off + 2] = vx;
    positions[off + 3] = vy;
  }

  return {
    finiteGuardPassed: sanitizedCount === 0,
    sanitizedCount
  };
}
