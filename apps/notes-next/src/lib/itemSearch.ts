import type { ItemRecord, SearchResponse } from "@lib/db-items"
import { ITEMS_APP_SEARCH_MAX_RESULTS } from "@lib/db-items/item-search-constants"
import { fetchWithTimeout, getErrorMessage, readJson } from "./api"

// Semantic search can spend up to 30 seconds waiting for a query embedding.
const SEARCH_TIMEOUT_MS = 45_000

export function searchResultsWithCurrentItems(
  results: SearchResponse["results"],
  items: ItemRecord[],
): SearchResponse["results"] {
  const currentByUid = new Map(items.map((item) => [item.uid, item]))
  return results.map((result) => {
    const current = currentByUid.get(result.item.uid)
    return current && current.revision > result.item.revision ? { ...result, item: current } : result
  })
}

export async function requestItemSearch(
  search: { userId: number; workspaceId: number; query: string },
  signal: AbortSignal,
  publish: (results: SearchResponse["results"], error: string | null) => void,
) {
  let data: SearchResponse
  try {
    data = await fetchWithTimeout(
      "/api/items/search",
      readJson<SearchResponse>,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...search, limit: ITEMS_APP_SEARCH_MAX_RESULTS }),
        signal,
      },
      SEARCH_TIMEOUT_MS,
    )
  } catch (error) {
    if (!signal.aborted) publish([], getErrorMessage(error))
    return
  }

  // Cancellation can also happen after the body was read but before this continuation.
  if (!signal.aborted) publish(data.results, null)
}
