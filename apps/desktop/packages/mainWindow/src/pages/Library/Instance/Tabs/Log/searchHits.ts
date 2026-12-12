import type { FESearchResult } from "@gd/core_module/bindings"

/** A log row's hits, and the index of its first hit among all hits. */
export interface RowHits {
  first: number
  results: FESearchResult[]
}

/** Groups hits by row. The core returns hits in log order, so a row's hits are adjacent. */
export function groupHitsByRow(
  results: FESearchResult[] | undefined
): Map<number, RowHits> {
  const rows = new Map<number, RowHits>()
  results?.forEach((result, position) => {
    const row = rows.get(result.entry_index)
    if (row) row.results.push(result)
    else rows.set(result.entry_index, { first: position, results: [result] })
  })
  return rows
}
