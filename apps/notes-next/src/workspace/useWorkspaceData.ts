"use client"

import { type ItemRecord, type SearchResponse, type UserSummary } from "@lib/db-items"
import { ITEMS_APP_SEARCH_MAX_RESULTS } from "@lib/db-items/item-search-constants"
import type { ItemKindKey } from "@lib/db-items/contracts/item-kinds"
import { useCallback, useEffect, useMemo } from "react"
import { readJson } from "@/lib/api"
import { updateItemsCacheList, updateItemsCacheUser } from "@/lib/itemsCache"
import { wasItemDeletionConfirmed } from "@/lib/userDeletedItems"
import { RESULTS_COLUMN_DEFAULT_WIDTH } from "@/lib/resultsColumn"
import {
  getMaxOpenItemsPreference,
  getNotesViewHiddenKindsPreference,
  getPasteUrlAsMarkdownPreference,
  getStoredResultsColumnWidth,
  normalizeUserPreferences,
  serializeUserPreferences,
  withPasteUrlAsMarkdownPreference,
} from "@/lib/userPreferences"
import { TAXONOMY_REFRESH_DEBOUNCE_MS } from "@/workspace/shared"
import { createListRefresh } from "./listRefresh"
import type { WorkspaceStateOutput } from "./useWorkspaceState"
import type { ResultsColumnLayoutOutput } from "./useResultsColumnLayout"

export function useWorkspaceData(ctx: WorkspaceStateOutput & ResultsColumnLayoutOutput) {
  const {
    activeWorkspaceIdRef,
    clampResultsColumnWidth,
    lastSavedPreferencesRef,
    setItems,
    setItemsLoading,
    setPreferredResultsColumnWidth,
    setResultsColumnWidth,
    setSearchResults,
    setUser,
    setUserPreferences,
    taxonomyRefreshTimeoutRef,
    userPreferences,
  } = ctx

  const pasteUrlAsMarkdown = getPasteUrlAsMarkdownPreference(userPreferences)

  const preferredMaxOpenItems = getMaxOpenItemsPreference(userPreferences)

  // A new array for the same choice would recompute every list that depends on it.
  const hiddenKindsKey = getNotesViewHiddenKindsPreference(userPreferences).join(",")
  const notesViewHiddenKinds = useMemo(
    () => (hiddenKindsKey === "" ? [] : (hiddenKindsKey.split(",") as ItemKindKey[])),
    [hiddenKindsKey],
  )

  const handlePasteUrlAsMarkdownChange = useCallback(
    (enabled: boolean) => {
      setUserPreferences((current) =>
        getPasteUrlAsMarkdownPreference(current) === enabled
          ? current
          : withPasteUrlAsMarkdownPreference(current, enabled),
      )
    },
    [setUserPreferences],
  )

  const applyLoadedUser = useCallback(
    (nextUser: UserSummary) => {
      const nextPreferences = normalizeUserPreferences(nextUser.preferences)
      const nextPreferredResultsColumnWidth =
        getStoredResultsColumnWidth(nextPreferences) ?? RESULTS_COLUMN_DEFAULT_WIDTH
      const normalizedUser: UserSummary = { ...nextUser, preferences: nextPreferences }
      lastSavedPreferencesRef.current = serializeUserPreferences(nextPreferences)
      setUser(normalizedUser)
      setUserPreferences(nextPreferences)
      setPreferredResultsColumnWidth(nextPreferredResultsColumnWidth)
      setResultsColumnWidth(clampResultsColumnWidth(nextPreferredResultsColumnWidth))
      updateItemsCacheUser(normalizedUser.id, normalizedUser)
    },
    [
      clampResultsColumnWidth,
      lastSavedPreferencesRef,
      setPreferredResultsColumnWidth,
      setResultsColumnWidth,
      setUser,
      setUserPreferences,
    ],
  )

  const { loadItems, loadLists, loadTaxonomy, watchWorkspace } = useMemo(
    () => createListRefresh(setItemsLoading),
    [setItemsLoading],
  )
  useEffect(watchWorkspace, [watchWorkspace])

  const runSearch = useCallback(
    async (userId: number, query: string, limit: number) => {
      const workspaceId = activeWorkspaceIdRef.current
      if (workspaceId === null) return []
      const response = await fetch("/api/items/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId,
          workspaceId,
          query,
          limit: Math.min(Math.max(limit, 1), ITEMS_APP_SEARCH_MAX_RESULTS),
        }),
      })
      const data = await readJson<SearchResponse>(response)
      if (activeWorkspaceIdRef.current !== workspaceId) return data.results
      setSearchResults(data.results)
      return data.results
    },
    [activeWorkspaceIdRef, setSearchResults],
  )

  const scheduleTaxonomyRefresh = useCallback(
    (userId: number) => {
      if (taxonomyRefreshTimeoutRef.current !== null) {
        window.clearTimeout(taxonomyRefreshTimeoutRef.current)
      }
      const workspaceId = activeWorkspaceIdRef.current
      if (workspaceId === null) return
      taxonomyRefreshTimeoutRef.current = window.setTimeout(() => {
        taxonomyRefreshTimeoutRef.current = null
        void loadTaxonomy(userId, workspaceId).catch(() => undefined)
      }, TAXONOMY_REFRESH_DEBOUNCE_MS)
    },
    [activeWorkspaceIdRef, loadTaxonomy, taxonomyRefreshTimeoutRef],
  )

  /** Merge a saved record into the lists in place, instead of refetching them. */
  const mergeSavedItem = useCallback(
    (userId: number, item: ItemRecord) => {
      if (activeWorkspaceIdRef.current !== item.workspaceId) return
      if (wasItemDeletionConfirmed(item.id)) return
      setItems((prev) => {
        if (prev.some((existing) => existing.id === item.id && existing.revision > item.revision))
          return prev
        const next = [...prev.filter((existing) => existing.id !== item.id), item]
        updateItemsCacheList(userId, item.workspaceId, "items", next)
        return next
      })
      // The search effect only re-runs when `items.length` changes, so an edit to
      // an already-listed note would otherwise leave stale text in the results.
      setSearchResults((prev) =>
        prev.some((result) => result.item.id === item.id)
          ? prev.map((result) =>
              result.item.id === item.id && !(result.item.revision > item.revision)
                ? { ...result, item }
                : result,
            )
          : prev,
      )
    },
    [activeWorkspaceIdRef, setItems, setSearchResults],
  )

  /** Drop a deleted record from the lists in place, instead of refetching them. */
  const forgetDeletedItem = useCallback(
    (userId: number, workspaceId: number, itemId: number) => {
      if (activeWorkspaceIdRef.current !== workspaceId) return
      setItems((prev) => {
        const next = prev.filter((existing) => existing.id !== itemId)
        updateItemsCacheList(userId, workspaceId, "items", next)
        return next
      })
      setSearchResults((prev) => prev.filter((result) => result.item.id !== itemId))
    },
    [activeWorkspaceIdRef, setItems, setSearchResults],
  )

  return {
    notesViewHiddenKinds,
    pasteUrlAsMarkdown,
    preferredMaxOpenItems,
    handlePasteUrlAsMarkdownChange,
    applyLoadedUser,
    loadItems,
    loadLists,
    runSearch,
    scheduleTaxonomyRefresh,
    mergeSavedItem,
    forgetDeletedItem,
  }
}

export type WorkspaceDataOutput = ReturnType<typeof useWorkspaceData>
