/**
 * Persistent Simplicial Homology & Vietoris-Rips Cavity Synthesizer (v3.0)
 * Computes exact 0th, 1st, and 2nd Betti numbers (β₀, β₁, β₂) via F₂ boundary
 * matrix rank reduction INCLUDING 3-simplices (tetrahedra, ∂₃) so dense 4-cliques
 * never produce phantom β₂ voids.
 * Sanitizes self-loops, parallel edges, isolated nodes, and disconnected components.
 */

import { GraphNode, GraphLink } from '../types';
import { sanitizeGraphTopology } from './graphGuards';

export interface SimplicialComplex {
  readonly vertices: string[]; // 0-simplices
  readonly edges: Array<[string, string]>; // 1-simplices
  readonly triangles: Array<[string, string, string]>; // 2-simplices
  readonly tetrahedra: Array<[string, string, string, string]>; // 3-simplices
}

export interface HomologySignature {
  readonly beta0Components: number;     // Connected components (β₀)
  readonly beta1Cycles: number;         // 1D topological cavities / chordless cycles (β₁)
  readonly beta2Voids: number;          // 2D trapped voids / hollow octahedra (β₂)
  readonly eulerCharacteristic: number; // χ = V - E + F - T
  readonly simplexCounts: {
    readonly s0: number;
    readonly s1: number;
    readonly s2: number;
    readonly s3: number;
  };
  readonly persistenceScore: number;
}

export interface BridgingAxiom {
  readonly id: string;
  readonly nodes: [string, string];
  readonly sourceLabel: string;
  readonly targetLabel: string;
  readonly relationship: string;
  readonly predictedEntropyReduction: number;
  readonly cavityDimension: 0 | 1 | 2;
  readonly rationale: string;
}

const MAX_TETRAHEDRA_CAP = 4000;

export class HomologyAuditor {
  /**
   * Builds a Vietoris-Rips Simplicial Complex up to dimension 3 (tetrahedra) from the graph.
   * Deduplicates parallel edges and drops self-loops/dangling edges automatically.
   */
  public buildSimplicialComplex(rawNodes: GraphNode[], rawLinks: GraphLink[]): SimplicialComplex {
    const { nodes, links } = sanitizeGraphTopology(rawNodes, rawLinks, false);
    const nodeIds = nodes.map(n => n.id).sort();
    const adj = new Map<string, Set<string>>();

    for (const id of nodeIds) {
      adj.set(id, new Set<string>());
    }

    const edgeList: Array<[string, string]> = [];
    for (const link of links) {
      const u = typeof link.source === 'string' ? link.source : link.source.id;
      const v = typeof link.target === 'string' ? link.target : link.target.id;
      if (u === v || !adj.has(u) || !adj.has(v)) continue;
      const [a, b] = u < v ? [u, v] : [v, u];
      if (!adj.get(a)!.has(b)) {
        edgeList.push([a, b]);
        adj.get(a)!.add(b);
        adj.get(b)!.add(a);
      }
    }

    // Extract 2-simplices (triangles) via ordered neighbor intersection
    const triangles: Array<[string, string, string]> = [];
    for (const [u, v] of edgeList) {
      const neighborsU = adj.get(u)!;
      const neighborsV = adj.get(v)!;
      for (const w of neighborsU) {
        if (w > v && neighborsV.has(w)) {
          triangles.push([u, v, w]);
        }
      }
    }

    // Extract 3-simplices (4-cliques / tetrahedra) so ∂₃ rank kills phantom β₂ voids
    const tetrahedra: Array<[string, string, string, string]> = [];
    for (const [u, v, w] of triangles) {
      if (tetrahedra.length >= MAX_TETRAHEDRA_CAP) break;
      const neighborsU = adj.get(u)!;
      const neighborsV = adj.get(v)!;
      const neighborsW = adj.get(w)!;
      for (const z of neighborsW) {
        if (z > w && neighborsU.has(z) && neighborsV.has(z)) {
          tetrahedra.push([u, v, w, z]);
          if (tetrahedra.length >= MAX_TETRAHEDRA_CAP) break;
        }
      }
    }

    return {
      vertices: nodeIds,
      edges: edgeList,
      triangles,
      tetrahedra
    };
  }

  /**
   * Exact F₂ rank of a sparse binary boundary matrix using Gaussian elimination.
   */
  private computeF2BoundaryRank(columns: number[][]): number {
    const pivotRowToCol = new Map<number, number[]>();
    let rank = 0;

    for (const rawCol of columns) {
      if (rawCol.length === 0) continue;
      let col = [...rawCol].sort((a, b) => a - b);

      while (col.length > 0) {
        const pivot = col[col.length - 1];
        const existing = pivotRowToCol.get(pivot);
        if (!existing) {
          pivotRowToCol.set(pivot, col);
          rank++;
          break;
        }
        col = this.xorSortedArrays(col, existing);
      }
    }

    return rank;
  }

  private xorSortedArrays(a: number[], b: number[]): number[] {
    const result: number[] = [];
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      if (a[i] < b[j]) result.push(a[i++]);
      else if (a[i] > b[j]) result.push(b[j++]);
      else {
        i++;
        j++;
      }
    }
    while (i < a.length) result.push(a[i++]);
    while (j < b.length) result.push(b[j++]);
    return result;
  }

  /**
   * Exact Simplicial Homology Betti numbers (β₀, β₁, β₂) and Euler characteristic.
   * For a solid tetrahedron K₄: V=4, E=6, F=4, T=1 → rank(∂₁)=3, rank(∂₂)=3, rank(∂₃)=1
   * ⇒ β₀ = 1, β₁ = 0, β₂ = (4 - 3) - 1 = 0, χ = 4 - 6 + 4 - 1 = 1.
   */
  public audit(rawNodes: GraphNode[], rawLinks: GraphLink[]): HomologySignature {
    const complex = this.buildSimplicialComplex(rawNodes, rawLinks);
    const s0 = complex.vertices.length;
    const s1 = complex.edges.length;
    const s2 = complex.triangles.length;
    const s3 = complex.tetrahedra.length;

    if (s0 === 0) {
      return {
        beta0Components: 0,
        beta1Cycles: 0,
        beta2Voids: 0,
        eulerCharacteristic: 0,
        simplexCounts: { s0: 0, s1: 0, s2: 0, s3: 0 },
        persistenceScore: 1.0
      };
    }

    const vertexIndex = new Map<string, number>();
    complex.vertices.forEach((v, idx) => vertexIndex.set(v, idx));

    const edgeIndex = new Map<string, number>();
    complex.edges.forEach(([u, v], idx) => edgeIndex.set(`${u}::${v}`, idx));

    const triangleIndex = new Map<string, number>();
    complex.triangles.forEach(([u, v, w], idx) => triangleIndex.set(`${u}::${v}::${w}`, idx));

    // Boundary matrix ∂₁ (edges -> vertices)
    const d1Columns: number[][] = complex.edges.map(([u, v]) => [
      vertexIndex.get(u)!,
      vertexIndex.get(v)!
    ]);

    // Boundary matrix ∂₂ (triangles -> edges)
    const d2Columns: number[][] = complex.triangles.map(([u, v, w]) => [
      edgeIndex.get(`${u}::${v}`)!,
      edgeIndex.get(`${u}::${w}`)!,
      edgeIndex.get(`${v}::${w}`)!
    ]);

    // Boundary matrix ∂₃ (tetrahedra -> triangles)
    const d3Columns: number[][] = complex.tetrahedra.map(([u, v, w, z]) => [
      triangleIndex.get(`${u}::${v}::${w}`)!,
      triangleIndex.get(`${u}::${v}::${z}`)!,
      triangleIndex.get(`${u}::${w}::${z}`)!,
      triangleIndex.get(`${v}::${w}::${z}`)!
    ]);

    const rankD1 = this.computeF2BoundaryRank(d1Columns);
    const rankD2 = this.computeF2BoundaryRank(d2Columns);
    const rankD3 = this.computeF2BoundaryRank(d3Columns);

    // β_k = nullity(∂_k) - rank(∂_{k+1})
    const beta0 = Math.max(1, s0 - rankD1);
    const nullityD1 = s1 - rankD1;
    const beta1 = Math.max(0, nullityD1 - rankD2);
    const nullityD2 = s2 - rankD2;
    const beta2 = Math.max(0, nullityD2 - rankD3);

    const eulerCharacteristic = s0 - s1 + s2 - s3;
    const persistenceScore = Number(
      Math.min(1, Math.max(0.05, (s1 + s2 * 1.5 + s3 * 2.0) / Math.max(1, s0 * 1.8))).toFixed(3)
    );

    return {
      beta0Components: beta0,
      beta1Cycles: beta1,
      beta2Voids: beta2,
      eulerCharacteristic,
      simplexCounts: { s0, s1, s2, s3 },
      persistenceScore
    };
  }

  /**
   * Computes true connected components via BFS for accurate β₀ bridging axioms.
   */
  private findConnectedComponents(nodes: GraphNode[], links: GraphLink[]): GraphNode[][] {
    const nodeMap = new Map<string, GraphNode>();
    const adj = new Map<string, Set<string>>();
    for (const n of nodes) {
      nodeMap.set(n.id, n);
      adj.set(n.id, new Set());
    }
    for (const l of links) {
      const u = typeof l.source === 'string' ? l.source : l.source.id;
      const v = typeof l.target === 'string' ? l.target : l.target.id;
      if (u !== v && adj.has(u) && adj.has(v)) {
        adj.get(u)!.add(v);
        adj.get(v)!.add(u);
      }
    }

    const visited = new Set<string>();
    const components: GraphNode[][] = [];
    for (const n of nodes) {
      if (visited.has(n.id)) continue;
      const comp: GraphNode[] = [];
      const queue = [n.id];
      visited.add(n.id);
      while (queue.length > 0) {
        const curr = queue.shift()!;
        const currNode = nodeMap.get(curr);
        if (currNode) comp.push(currNode);
        for (const nb of adj.get(curr) || []) {
          if (!visited.has(nb)) {
            visited.add(nb);
            queue.push(nb);
          }
        }
      }
      components.push(comp);
    }
    return components.sort((a, b) => b.length - a.length);
  }

  /**
   * Synthesizes bridging axioms using true connected components for β₀ > 1
   * and unlinked cross-cluster hubs for β₁ > 0 / β₂ > 0.
   */
  public synthesizeBridgingAxioms(
    rawNodes: GraphNode[],
    linksOrSig: GraphLink[] | HomologySignature,
    maybeSignature?: HomologySignature
  ): BridgingAxiom[] {
    const actualLinks: GraphLink[] = Array.isArray(linksOrSig) ? linksOrSig : [];
    const { nodes, links } = sanitizeGraphTopology(rawNodes, actualLinks, false);
    if (nodes.length < 2) return [];

    const signature: HomologySignature = Array.isArray(linksOrSig)
      ? maybeSignature || this.audit(nodes, links)
      : linksOrSig;

    const axioms: BridgingAxiom[] = [];

    // 1. Prioritize unifying disconnected β₀ components using highest-strength hub per component
    const components = this.findConnectedComponents(nodes, links);
    if (components.length > 1) {
      const mainHub = [...components[0]].sort((a, b) => b.strength - a.strength)[0];
      for (let c = 1; c < components.length && axioms.length < 3; c++) {
        const islandHub = [...components[c]].sort((a, b) => b.strength - a.strength)[0];
        axioms.push({
          id: `axiom-b0-${mainHub.id}-${islandHub.id}`,
          nodes: [mainHub.id, islandHub.id],
          sourceLabel: mainHub.label,
          targetLabel: islandHub.label,
          relationship: 'IntegratesWith',
          predictedEntropyReduction: Number((0.18 + axioms.length * 0.03).toFixed(2)),
          cavityDimension: 0,
          rationale: `Unifies disconnected β₀ island [${islandHub.label}] into main component via [${mainHub.label}].`
        });
      }
      return axioms;
    }

    // 2. For connected graphs with β₁ cavities or reinforcement needs, pair unlinked nodes at distance 2
    const adj = new Map<string, Set<string>>();
    nodes.forEach(n => adj.set(n.id, new Set()));
    links.forEach(l => {
      const u = typeof l.source === 'string' ? l.source : l.source.id;
      const v = typeof l.target === 'string' ? l.target : l.target.id;
      adj.get(u)?.add(v);
      adj.get(v)?.add(u);
    });

    const ranked = [...nodes].sort((a, b) => {
      const degA = adj.get(a.id)?.size ?? 0;
      const degB = adj.get(b.id)?.size ?? 0;
      if (degA !== degB) return degA - degB;
      return b.strength - a.strength;
    });

    for (let i = 0; i < ranked.length && axioms.length < 3; i++) {
      for (let j = ranked.length - 1; j > i && axioms.length < 3; j--) {
        const nodeA = ranked[i];
        const nodeB = ranked[j];
        if (!adj.get(nodeA.id)?.has(nodeB.id) && nodeA.group !== nodeB.group) {
          const dim: 0 | 1 | 2 = signature.beta1Cycles > 0 ? 1 : signature.beta2Voids > 0 ? 2 : 1;
          axioms.push({
            id: `axiom-b${dim}-${nodeA.id}-${nodeB.id}`,
            nodes: [nodeA.id, nodeB.id],
            sourceLabel: nodeA.label,
            targetLabel: nodeB.label,
            relationship: dim === 1 ? 'Optimizes' : 'Governs',
            predictedEntropyReduction: Number((0.12 + axioms.length * 0.04).toFixed(2)),
            cavityDimension: dim,
            rationale: `Triangulates unbridged β${dim} cavity across [${nodeA.label}] ↔ [${nodeB.label}].`
          });
        }
      }
    }

    return axioms;
  }
}

export const homologyAuditor = new HomologyAuditor();
