"use client"

import type { ItemRecord } from "@lib/db-items"
import { useCallback, useLayoutEffect, useMemo, useReducer, useRef } from "react"
import { readJson } from "@/lib/api"
import { requestItemSearch, searchResultsWithCurrentItems } from "@/lib/itemSearch"
import { updateItemsCacheList } from "@/lib/itemsCache"
import {
  type DisplayItemItem,
  buildCategoryItemGroups,
  getGroupSortTime,
  getItemSortTime,
} from "@/lib/itemGroups"
import { type StatusItemGroup, type TagItemGroup } from "@/components/items/ResultsColumn"
import { compareItemGroups } from "@/workspace/shared"
import type { WorkspaceStateOutput } from "./useWorkspaceState"
import type { WorkspaceDataOutput } from "./useWorkspaceData"
import type { OpenItemEntriesOutput } from "./useOpenItemEntries"

export function useItemLists(
  ctx: WorkspaceStateOutput & WorkspaceDataOutput & OpenItemEntriesOutput,
) {
  const {
    activeView,
    activeWorkspaceId,
    activeWorkspaceIdRef,
    categories,
    items,
    loadCategories,
    loadItems,
    loadTags,
    notesViewHiddenKinds,
    remapEntriesAfterCategoryChange,
    searchMode,
    searchResults,
    selectedTagId,
    setSearchErrorMessage,
    setSearchLoading,
    setSearchResults,
    setStatuses,
    statuses,
    tags,
    trimmedSearchQuery,
    user,
  } = ctx

  // A refresh can finish after the query changed. Only invalidate the search here.
  // The effect always reads the current query, user and workspace.
  const [searchVersion, refreshSearch] = useReducer((version: number) => version + 1, 0)
  const userId = user?.id
  const searchScope = useMemo(
    () =>
      userId !== undefined && activeWorkspaceId !== null && trimmedSearchQuery
        ? { userId, workspaceId: activeWorkspaceId, query: trimmedSearchQuery }
        : null,
    [activeWorkspaceId, trimmedSearchQuery, userId],
  )
  const previousScope = useRef<typeof searchScope>(null)
  useLayoutEffect(() => {
    const scopeChanged = previousScope.current !== searchScope
    previousScope.current = searchScope
    if (!searchScope && !scopeChanged) return

    setSearchErrorMessage(null)
    if (scopeChanged || !searchScope) {
      setSearchResults([])
      setSearchLoading(searchScope !== null)
    }
    if (!searchScope) return

    const controller = new AbortController()
    const timeoutId = window.setTimeout(
      () => {
        void requestItemSearch(searchScope, controller.signal, (results, error) => {
          if (error === null) setSearchResults(results)
          setSearchErrorMessage(error)
          setSearchLoading(false)
        })
      },
      scopeChanged ? 250 : 0,
    )
    return () => {
      window.clearTimeout(timeoutId)
      controller.abort()
    }
  }, [
    items.length,
    searchScope,
    searchVersion,
    setSearchErrorMessage,
    setSearchLoading,
    setSearchResults,
  ])

  const matchesSelectedTag = useCallback(
    (item: ItemRecord) =>
      selectedTagId === null || item.tags.some((tag) => tag.id === selectedTagId),
    [selectedTagId],
  )

  const selectsItem = useCallback(
    (item: ItemRecord) => activeView.selects(item, { notesViewHiddenKinds }),
    [activeView, notesViewHiddenKinds],
  )

  const searchItems = useMemo<DisplayItemItem[]>(() => {
    if (!searchMode) {
      return []
    }

    // A search can return the revision that preceded a save in this workspace.
    return searchResultsWithCurrentItems(searchResults, items)
      .filter((result) => matchesSelectedTag(result.item))
      .sort((left, right) => right.similarity - left.similarity)
      .map((result) => ({
        item: result.item,
        relevance: result.similarity,
      }))
  }, [items, matchesSelectedTag, searchMode, searchResults])

  // Only the main view filters by kind. Navigation always spans the workspace.
  const viewItems = useMemo(() => items.filter(selectsItem), [items, selectsItem])

  const allItemItems = useMemo<DisplayItemItem[]>(
    () =>
      [...items]
        .sort((left, right) => getItemSortTime(right) - getItemSortTime(left))
        .map((item) => ({ item })),
    [items],
  )

  const allCategoryItems = useMemo<DisplayItemItem[]>(
    () => allItemItems.filter(({ item }) => matchesSelectedTag(item)),
    [allItemItems, matchesSelectedTag],
  )

  const categoryItemGroups = useMemo(
    () => buildCategoryItemGroups(categories, allCategoryItems),
    [categories, allCategoryItems],
  )

  const tagItemGroups = useMemo<TagItemGroup[]>(() => {
    const itemsByTag = new Map<number, DisplayItemItem[]>()
    for (const tag of tags) {
      itemsByTag.set(tag.id, [])
    }

    for (const item of allItemItems) {
      for (const tag of item.item.tags) {
        itemsByTag.get(tag.id)?.push(item)
      }
    }

    return tags
      .map((tag) => {
        const items = itemsByTag.get(tag.id) ?? []

        return {
          tag,
          items,
          sortTime: getGroupSortTime(items),
        }
      })
      .sort(compareItemGroups)
  }, [allItemItems, tags])

  const statusItemGroups = useMemo<StatusItemGroup[]>(
    () =>
      statuses.map((status) => ({
        status,
        items: allItemItems.filter(({ item }) => item.status?.id === status.id),
      })),
    [allItemItems, statuses],
  )

  const noStatusItems = useMemo(
    () => allItemItems.filter(({ item }) => item.status === null),
    [allItemItems],
  )

  const selectedTag = useMemo(
    () => (selectedTagId === null ? null : (tags.find((c) => c.id === selectedTagId) ?? null)),
    [tags, selectedTagId],
  )

  const refreshResults = useCallback(
    async (userId: number) => {
      const workspaceId = activeWorkspaceIdRef.current
      if (workspaceId === null) return { latestItems: [], latestCategories: [], latestTags: [] }
      const [latestItems, latestCategories, latestTags, statusData] = await Promise.all([
        loadItems(userId),
        loadCategories(userId),
        loadTags(userId),
        fetch(`/api/statuses?workspaceId=${workspaceId}`, { cache: "no-store" }).then(
          readJson<import("@lib/db-items").StatusesResponse>,
        ),
      ])
      if (activeWorkspaceIdRef.current !== workspaceId)
        return { latestItems: [], latestCategories: [], latestTags: [] }
      setStatuses(statusData.statuses)
      updateItemsCacheList(userId, workspaceId, "statuses", statusData.statuses)
      remapEntriesAfterCategoryChange(
        latestItems,
        latestCategories,
        statusData.statuses,
        latestTags,
      )
      refreshSearch()
      return { latestItems, latestCategories, latestTags }
    },
    [
      activeWorkspaceIdRef,
      loadItems,
      loadCategories,
      loadTags,
      setStatuses,
      remapEntriesAfterCategoryChange,
      refreshSearch,
    ],
  )

  return {
    viewItems,
    matchesSelectedTag,
    searchItems,
    allItemItems,
    allCategoryItems,
    categoryItemGroups,
    tagItemGroups,
    statusItemGroups,
    noStatusItems,
    selectedTag,
    refreshResults,
    refreshSearch,
  }
}

export type ItemListsOutput = ReturnType<typeof useItemLists>
