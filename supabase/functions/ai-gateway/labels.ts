// labels.ts — auto-numbering helper for token labels
// Mirrors autoNumberLabel/escapeRegex from src/components/campaigns/CampaignMapViewer.tsx
// Keep in sync with that source when the algorithm changes.

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Given a base label and current tokens on the map, compute the label for the new token
 *  (with numbering) and, if a pure-name collision exists, the id and new label of the
 *  existing token that must be renamed to "{base} 1". */
export function autoNumberLabel(
  base: string,
  existing: Array<{ id: string; label: string }>,
): { renamedId: string | null; renamedLabel: string | null; newLabel: string } {
  const trimBase = base.trim()
  if (!trimBase) return { renamedId: null, renamedLabel: null, newLabel: base }
  const familyRe = new RegExp(`^${escapeRegex(trimBase)}(\\s+\\d+)?$`, 'i')
  const family = existing.filter(t => familyRe.test(t.label.trim()))
  if (family.length === 0) return { renamedId: null, renamedLabel: null, newLabel: trimBase }

  const pure = family.find(t => !/\s+\d+$/.test(t.label.trim()))
  if (pure) {
    const usedNums = new Set<number>([1])
    for (const t of family) {
      if (t.id === pure.id) continue
      const m = t.label.trim().match(/\s+(\d+)$/)
      if (m) usedNums.add(parseInt(m[1]!, 10))
    }
    let next = 2
    while (usedNums.has(next)) next++
    return { renamedId: pure.id, renamedLabel: `${trimBase} 1`, newLabel: `${trimBase} ${next}` }
  }

  const maxNum = family.reduce((mx, t) => {
    const m = t.label.trim().match(/\s+(\d+)$/)
    return m ? Math.max(mx, parseInt(m[1]!, 10)) : mx
  }, 0)
  return { renamedId: null, renamedLabel: null, newLabel: `${trimBase} ${maxNum + 1}` }
}
