interface PostViewsLeadInput {
  baseSections: readonly { key: string }[];
  sideSections: readonly { key: string }[];
  viewsIdxInSide: number;
  beforeKeys: ReadonlySet<string>;
  afterKeys: ReadonlySet<string>;
  rescueLeadKeys: ReadonlySet<string>;
  baseByKey: ReadonlyMap<string, { idx: number }>;
  sideByKey: ReadonlyMap<string, { idx: number }>;
  baseViewsLead: ReadonlyMap<string, number>;
  sideViewsLead: ReadonlyMap<string, number>;
  baseLeadMap: ReadonlyMap<string, ReadonlyMap<string, number>>;
  sideLeadMap: ReadonlyMap<string, ReadonlyMap<string, number>>;
}

export function createPostViewsLeadMatcher(input: PostViewsLeadInput): (comment: string) => Map<string, number> {
  const {
    baseSections,
    sideSections,
    viewsIdxInSide,
    beforeKeys,
    afterKeys,
    rescueLeadKeys,
    baseByKey,
    sideByKey,
    baseViewsLead,
    sideViewsLead,
    baseLeadMap,
    sideLeadMap,
  } = input;
  const postSections = sideSections.slice(viewsIdxInSide + 1);
  if (postSections.length === 0) return () => new Map<string, number>();
  const postAfterPos = new Map<string, number>();
  const postAfterList: Array<{ key: string; baseIdx: number; postPos: number }> = [];
  postSections.forEach((sec, postPos) => {
    if (!afterKeys.has(sec.key)) return;
    const baseIdx = baseByKey.get(sec.key)?.idx;
    if (baseIdx === undefined) return;
    postAfterPos.set(sec.key, postPos);
    postAfterList.push({ key: sec.key, baseIdx, postPos });
  });
  const preTransferKeys = new Map<number, string[]>();
  postSections.forEach((sec, p) => {
    if (!beforeKeys.has(sec.key)) return;
    const bEntry = baseByKey.get(sec.key);
    if (bEntry === undefined) return;
    const keys = [sec.key];
    for (let k = bEntry.idx - 1; k >= 0; k -= 1) {
      const prevKey = baseSections[k]!.key;
      if (sideByKey.has(prevKey)) break;
      keys.push(prevKey);
    }
    preTransferKeys.set(p, keys);
  });
  const afterTransferTargets: Array<{ key: string; targets: number[] }> = [];
  for (const a of afterKeys) {
    const aBaseIdx = baseByKey.get(a)?.idx;
    if (aBaseIdx === undefined) continue;
    const aPostPos = postAfterPos.get(a);
    const targets: number[] = [];
    if (aPostPos === undefined) {
      for (let p = 0; p < postSections.length; p += 1) {
        const sKey = postSections[p]!.key;
        const sBaseIdx = afterKeys.has(sKey) ? baseByKey.get(sKey)?.idx : undefined;
        let d1 = false;
        if (sBaseIdx !== undefined && sBaseIdx > aBaseIdx) {
          d1 = true;
          for (let k = aBaseIdx + 1; k < sBaseIdx; k += 1) {
            if (postAfterPos.has(baseSections[k]!.key)) { d1 = false; break; }
          }
        }
        const d2 = (sBaseIdx === undefined || sBaseIdx > aBaseIdx) &&
          !postAfterList.some((b) => b.baseIdx < aBaseIdx && b.postPos >= p) &&
          !postAfterList.some((c) => c.baseIdx > aBaseIdx && c.key !== sKey && c.postPos <= p);
        if (d1 || d2) targets.push(p);
      }
    } else {
      const inv = postAfterList.filter((x) => (aBaseIdx < x.baseIdx) !== (aPostPos < x.postPos));
      if (inv.length === 0) continue;
      const nonInv = postAfterList.filter((x) => x.key !== a && (aBaseIdx < x.baseIdx) === (aPostPos < x.postPos));
      let lo = -1;
      let hi = postSections.length;
      for (const x of nonInv) {
        if (x.baseIdx < aBaseIdx && x.postPos > lo) lo = x.postPos;
        if (x.baseIdx > aBaseIdx && x.postPos < hi) hi = x.postPos;
      }
      const upInv = inv.filter((x) => x.postPos > aPostPos && x.postPos < hi);
      const downInv = inv.filter((x) => x.postPos < aPostPos && x.postPos > lo);
      const maxUp = upInv.length > 0 ? Math.max(...upInv.map((x) => x.postPos)) : -1;
      const minDown = downInv.length > 0 ? Math.min(...downInv.map((x) => x.postPos)) : postSections.length;
      for (let p = 0; p < postSections.length; p += 1) {
        if (p === aPostPos) continue;
        const isAfter = afterKeys.has(postSections[p]!.key);
        const hitUp = maxUp >= 0 && (p === maxUp || p === hi || (!isAfter && p > maxUp && p < hi));
        const hitDown = minDown < postSections.length && (p === minDown || (!isAfter && p > lo && p < minDown));
        if (hitUp || hitDown) targets.push(p);
      }
    }
    if (targets.length > 0) afterTransferTargets.push({ key: a, targets });
  }
  return (comment: string): Map<string, number> => {
    const surplus = postSections.map((sec) => {
      const sLead = sideLeadMap.get(sec.key)?.get(comment) ?? 0;
      const ownBase = afterKeys.has(sec.key) ? (baseLeadMap.get(sec.key)?.get(comment) ?? 0) : 0;
      return Math.max(0, sLead - ownBase);
    });
    const sources: Array<{ cap: number; edges: Array<{ v: number; cap: number }> }> = [];
    if (preTransferKeys.size > 0) {
      let preLeftBase = 0;
      for (const key of beforeKeys) {
        const sEntry = sideByKey.get(key);
        if (sEntry === undefined || sEntry.idx > viewsIdxInSide) preLeftBase += baseLeadMap.get(key)?.get(comment) ?? 0;
      }
      let preStayedGain = Math.max(0, (sideViewsLead.get(comment) ?? 0) - (baseViewsLead.get(comment) ?? 0));
      for (let i = 0; i < viewsIdxInSide; i += 1) {
        const key = sideSections[i]!.key;
        preStayedGain += Math.max(0, (sideLeadMap.get(key)?.get(comment) ?? 0) - (baseLeadMap.get(key)?.get(comment) ?? 0));
      }
      const preViewsExported = Math.max(0, preLeftBase - preStayedGain);
      if (preViewsExported > 0) {
        const edges: Array<{ v: number; cap: number }> = [];
        for (const [v, keys] of preTransferKeys) {
          if (surplus[v]! <= 0) continue;
          let edgeCap = 0;
          for (const k of keys) edgeCap += baseLeadMap.get(k)?.get(comment) ?? 0;
          if (edgeCap > 0) edges.push({ v, cap: edgeCap });
        }
        if (edges.length > 0) sources.push({ cap: preViewsExported, edges });
      }
    }
    for (const entry of afterTransferTargets) {
      const bLead = baseLeadMap.get(entry.key)?.get(comment) ?? 0;
      const sLead = sideByKey.has(entry.key) ? (sideLeadMap.get(entry.key)?.get(comment) ?? 0) : 0;
      const cap = Math.max(0, bLead - sLead);
      if (cap <= 0) continue;
      const edges = entry.targets.filter((v) => surplus[v]! > 0).map((v) => ({ v, cap }));
      if (edges.length > 0) sources.push({ cap, edges });
    }
    const dstRem = surplus.slice();
    if (sources.length > 0) {
      const flow = sources.map((src) => src.edges.map(() => 0));
      const srcRem = sources.map((src) => src.cap);
      const augment = (allowRescue: boolean): void => {
        const push = (u: number, seenL: Set<number>, seenR: Set<number>): boolean => {
          const edges = sources[u]!.edges;
          for (let ei = 0; ei < edges.length; ei += 1) {
            const { v, cap } = edges[ei]!;
            if (flow[u]![ei]! >= cap || (!allowRescue && rescueLeadKeys.has(postSections[v]!.key)) || seenR.has(v)) continue;
            seenR.add(v);
            if (dstRem[v]! > 0) {
              dstRem[v]! -= 1;
              flow[u]![ei]! += 1;
              return true;
            }
            for (let u2 = 0; u2 < sources.length; u2 += 1) {
              if (seenL.has(u2)) continue;
              const ei2 = sources[u2]!.edges.findIndex((e) => e.v === v);
              if (ei2 >= 0 && flow[u2]![ei2]! > 0) {
                seenL.add(u2);
                if (push(u2, seenL, seenR)) {
                  flow[u2]![ei2]! -= 1;
                  flow[u]![ei]! += 1;
                  return true;
                }
              }
            }
          }
          return false;
        };
        for (let u = 0; u < sources.length; u += 1) {
          while (srcRem[u]! > 0 && push(u, new Set([u]), new Set())) srcRem[u]! -= 1;
        }
      };
      augment(false);
      augment(true);
    }
    const added = new Map<string, number>();
    for (let v = 0; v < postSections.length; v += 1) {
      if (dstRem[v]! > 0) added.set(postSections[v]!.key, dstRem[v]!);
    }
    return added;
  };
}
