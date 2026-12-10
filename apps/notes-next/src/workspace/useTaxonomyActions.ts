"use client"

import {
  type BootstrapResponse,
  type CategoryRecord,
  type CreateCategoryResponse,
  type CreateTagResponse,
  type DeleteTagResponse,
  type ItemRecord,
  type SubcategoryRecord,
  type TagRecord,
  type UpdateTagResponse,
  type WorkspaceRecord,
} from "@lib/db-items"
import { getCategoryNameError } from "@lib/db-items/contracts/category-name"
import { type ItemGroupActionResponse } from "@lib/db-items/contracts/item-group-actions"
import {
  applyItemGroupResult,
  applyItemGroupResultToCategories,
  refileAfterGroupResult,
} from "@/lib/itemGroupActions"
import { useCallback, useMemo, useRef } from "react"
import { RequestError, getErrorMessage, readJson } from "@/lib/api"
import { normalizeLabel } from "@/lib/strings"
import { type TextCaptureFormState } from "@/types/items"
import { updateItemsCacheList, writeItemsCache } from "@/lib/itemsCache"
import {
  type OpenItemKey,
  createEmptyOpenItemsState,
  findEntryForItem,
  isEmptyDraft,
  itemEntryKey,
} from "@/stores/openItems"
import { useItemsAppStore } from "@/stores/itemsAppStore"
import { useWorkspaceStore } from "@/stores/workspaceStore"
import { createSaveAttempts } from "@/lib/saveAttempts"
import { differingItemFields, serializeItemDraft } from "@/lib/itemDraft"
import { itemToFormState } from "@/types/items"
import { timePart } from "@/capabilities/time/draft"
import { filingPart } from "@/capabilities/taxonomy"
import {
  type StoredItemChange,
  changesNothing,
  draftAfterListWrite,
  runListWrite,
  storedItemFields,
} from "@/lib/listWrites"
import { collectSessionFlushEntries, stateWithDetachedSaves } from "@/lib/openItemsExit"
import { isPreferencesObject } from "@/lib/userPreferences"
import { newPublicUid } from "@/lib/publicUid"
import { canSaveEntry } from "@/views/registry"
import {
  type ItemFiling,
  isSameFiling,
  existingFiling,
  filingLabel,
  itemFilingLabel,
  upsertCategory,
} from "@/lib/itemFiling"
import {
  applyTaxonomyToOpenOrDetached,
  forgetDeletedTagLabel,
  pruneDeletedTagsFromDetachedSaves,
  recoverPrunedTagIds,
  runTrackedDelete,
  runTrackedTaxonomy,
  settleBackgroundWrites,
} from "@/lib/detachedTaxonomy"
import { mergeStartupItems, mergeStartupTags } from "@/lib/startupItems"
import { isResultsDrawerLayout } from "@/lib/resultsColumn"
import { isEntryDirty } from "@/workspace/shared"
import type { WorkspaceStateOutput } from "./useWorkspaceState"
import type { WorkspaceDataOutput } from "./useWorkspaceData"
import type { ItemSaveEngineOutput } from "./useItemSaveEngine"
import type { OpenItemEntriesOutput } from "./useOpenItemEntries"
import type { ItemListsOutput } from "./useItemLists"

/** Browsers refuse a keepalive request whose body is 64 KiB or more; this leaves room. */
const KEEPALIVE_BODY_LIMIT = 60 * 1024
const BACKGROUND_WRITE_TIMEOUT_MS = 30_000

export function useTaxonomyActions(
  ctx: WorkspaceStateOutput &
    WorkspaceDataOutput &
    ItemSaveEngineOutput &
    OpenItemEntriesOutput &
    ItemListsOutput,
) {
  const timeSaveAttempts = useMemo(createSaveAttempts, [])
  // The last list write for each item, so the next one for that item waits its turn.
  const listWritesByItemRef = useRef(new Map<number, Promise<void>>())
  const pendingDeletesByItemRef = useRef(new Map<number, Promise<boolean>>())
  const deletedTagIdsRef = useRef(new Set<number>())
  const deletingTagLabelsRef = useRef(new Map<string, Set<string>>())
  const latestCleanupRefreshRef = useRef(0)
  const categoryCreatesRef = useRef(new Map<string, Promise<CategoryRecord | null>>())

  const {
    activeKey,
    activeWorkspaceId,
    activeWorkspaceIdRef,
    applyServerItemToEntry,
    backgroundWritesRef,
    categories,
    categoriesRef,
    clearMessages,
    closeEntriesForItemInStore,
    closeIfDrawer,
    createdTagLabelsRef,
    creatingTagLabelsRef,
    deletingTag,
    detachedSavesRef,
    directWritesRef,
    editTagLabel,
    editingTag,
    fallbackTagId,
    groupDeferredSaveKeysRef,
    itemsRef,
    mergeSavedItem,
    loadItems,
    openDraftEntry,
    openItemEntry,
    patchEntry,
    patchEntryForm,
    patchEveryEntry,
    pendingTaxonomyByUidRef,
    persistOpenItemsRef,
    queuedAutosaveKeysRef,
    recoverPrunedTagIdsRef,
    refreshResults,
    rehydrateOpenItems,
    remapEntriesAfterCategoryChange,
    saveEntry,
    scheduleTaxonomyRefresh,
    saveInFlightRef,
    searchMode,
    selectedTagId,
    setActiveWorkspaceId,
    setCategories,
    setCreateCategoryPending,
    setCreateStatusPending,
    setCreateTagPending,
    setDeleteTagPending,
    setDeletingItemId,
    setDeletingTag,
    setEditTagLabel,
    setEditTagPending,
    setEditingTag,
    setErrorMessage,
    setItems,
    setSearchResults,
    setSelectedTagId,
    setStatusMessage,
    setStatuses,
    setTags,
    setUserPreferences,
    setWorkspaces,
    statuses,
    tags,
    tagsRef,
    taxonomyRefreshTimeoutRef,
    trimmedSearchQuery,
    user,
    userRef,
  } = ctx

  const handleTagValuesChange = (
    nextValues: string[],
    targetKey: OpenItemKey | null = activeKey,
  ) => {
    const cleanedValues: string[] = []
    const seen = new Set<string>()

    for (const rawValue of nextValues) {
      const value = normalizeLabel(rawValue)
      const normalized = normalizeLabel(value)
      if (normalized === "" || seen.has(normalized)) {
        continue
      }
      seen.add(normalized)
      cleanedValues.push(value)
    }

    const nextSelectedTagIds = cleanedValues.flatMap((value) => {
      const matchingTag = tags.find((tag) => normalizeLabel(tag.label) === normalizeLabel(value))
      return matchingTag ? [matchingTag.id] : []
    })
    const nextPendingLabels = cleanedValues.filter(
      (value) => !tags.some((tag) => normalizeLabel(tag.label) === normalizeLabel(value)),
    )

    if (targetKey === null) return

    patchEntry(targetKey, (entry) => ({
      form: { ...entry.form, selectedTagIds: nextSelectedTagIds },
      pendingTagLabels: nextPendingLabels,
    }))
    nextPendingLabels.forEach((label) => {
      void handleCreateTag(label, targetKey)
    })
  }

  const createWorkspaceStatus = async (rawLabel: string) => {
    if (!user || activeWorkspaceId === null) return null
    const label = rawLabel.trim().toLocaleLowerCase()
    if (!label) return null
    const existingStatus = statuses.find(
      (status) => normalizeLabel(status.label) === normalizeLabel(label),
    )
    if (existingStatus) return existingStatus.id
    setCreateStatusPending(true)
    try {
      const response = await fetch("/api/statuses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: user.id, workspaceId: activeWorkspaceId, label }),
        signal: AbortSignal.timeout(BACKGROUND_WRITE_TIMEOUT_MS),
      })
      const data = await readJson<import("@lib/db-items").StatusResponse>(response)
      if (useWorkspaceStore.getState().activeWorkspaceId !== activeWorkspaceId) return null
      setStatuses((current) =>
        [...current.filter((s) => s.id !== data.status.id), data.status].sort(
          (a, b) => a.position - b.position,
        ),
      )
      setStatusMessage(`Status “${data.status.label}” added.`)
      return data.status.id
    } finally {
      setCreateStatusPending(false)
    }
  }

  const isSameTaxonomyScope = (userId: number | null, workspaceId: number | null) =>
    useWorkspaceStore.getState().user?.id === userId &&
    useWorkspaceStore.getState().activeWorkspaceId === workspaceId

  const taxonomyTargetDeps = (userId: number | null, workspaceId: number | null) => ({
    getOpenItems: () => useItemsAppStore.getState().openItems,
    detachedSaves: detachedSavesRef.current,
    pendingTaxonomyByUid: pendingTaxonomyByUidRef.current,
    directWrites: backgroundWritesRef.current,
    isSameScope: () => isSameTaxonomyScope(userId, workspaceId),
    patchEntry,
    persistOpenItems: () => persistOpenItemsRef.current(),
    saveEntry,
  })

  const runTrackedTaxonomyForTarget = (
    targetKey: OpenItemKey,
    targetUid: string,
    userId: number | null,
    workspaceId: number | null,
    work: () => Promise<boolean>,
  ) =>
    runTrackedTaxonomy(taxonomyTargetDeps(userId, workspaceId), targetKey, targetUid, work)

  const handleCreateStatus = async (
    rawLabel: string,
    targetKey: OpenItemKey | null = activeKey,
  ) => {
    if (targetKey === null) return
    const target = useItemsAppStore.getState().openItems.find((entry) => entry.key === targetKey)
    if (!target) return
    const targetUid = target.uid
    const userId = user?.id ?? null
    const workspaceId = activeWorkspaceId
    await runTrackedTaxonomyForTarget(targetKey, targetUid, userId, workspaceId, async () => {
      try {
        const statusId = await createWorkspaceStatus(rawLabel)
        if (statusId === null) return true
        if (!isSameTaxonomyScope(userId, workspaceId)) return true
        applyTaxonomyToOpenOrDetached(
          taxonomyTargetDeps(userId, workspaceId),
          targetKey,
          targetUid,
          (entry) => ({ form: { ...entry.form, selectedStatusId: statusId } }),
          (record) => ({ ...record, form: { ...record.form, selectedStatusId: statusId } }),
        )
        return true
      } catch (error) {
        setErrorMessage(getErrorMessage(error))
        return false
      }
    })
  }

  /**
   * Opening a note no longer waits for anything. The outgoing entry keeps its
   * draft in memory and its own autosave, so there is nothing to lose by
   * switching immediately.
   */

  const handleOpenItemFromResults = (item: ItemRecord) => {
    clearMessages()
    openItemEntry(item)

    const key = findEntryForItem(useItemsAppStore.getState(), item)?.key ?? itemEntryKey(item.id)
    patchEntry(key, {
      autofocus: !isResultsDrawerLayout(),
      revealText: searchMode ? trimmedSearchQuery : null,
    })
    closeIfDrawer()
  }

  const handleAddItemForCategory = (
    category: CategoryRecord | null,
    subcategory: SubcategoryRecord | null = null,
  ) => {
    clearMessages()
    const filing = { categoryId: category?.id ?? null, subcategoryId: subcategory?.id ?? null }
    openDraftEntry({ ...filing, categoryLabel: itemFilingLabel({ category, subcategory }) })
    closeIfDrawer()
  }

  const handleAddItemForTag = (tag: TagRecord) => {
    clearMessages()
    openDraftEntry({ tagIds: [tag.id] })
    closeIfDrawer()
  }

  const handleSelectFiling = (
    destination: ItemFiling,
    targetKey: OpenItemKey | null = activeKey,
  ) => {
    if (targetKey === null) return
    const filing = existingFiling(categories, destination)
    patchEntry(targetKey, (entry) => ({
      form: {
        ...entry.form,
        selectedCategoryId: filing.categoryId,
        selectedSubcategoryId: filing.subcategoryId,
      },
      categoryInputValue: filingLabel(categories, filing),
    }))
  }

  const handleSelectSubcategory = (rawId: string, targetKey: OpenItemKey | null = activeKey) => {
    if (targetKey === null) return
    const id = rawId === "" ? null : Number.parseInt(rawId, 10)
    patchEntry(targetKey, (entry) => {
      const filing = existingFiling(categories, {
        categoryId: entry.form.selectedCategoryId,
        // Choosing the current subcategory again clears it.
        subcategoryId: id === entry.form.selectedSubcategoryId ? null : id,
      })
      return {
        form: { ...entry.form, selectedSubcategoryId: filing.subcategoryId },
        categoryInputValue: filingLabel(categories, filing),
      }
    })
  }

  const handleSelectStatus = (rawId: string, targetKey: OpenItemKey | null = activeKey) => {
    if (targetKey === null) return
    const id = rawId === "" ? null : Number.parseInt(rawId, 10)
    if (id !== null && !statuses.some((status) => status.id === id)) return
    patchEntryForm(targetKey, (form) => ({ ...form, selectedStatusId: id }))
  }

  const createWorkspaceTag = async (rawLabel: string): Promise<TagRecord | null> => {
    const workspaceId = activeWorkspaceId
    if (!user || workspaceId === null) {
      throw new Error("Sign in before adding tags.")
    }
    const label = rawLabel.trim()
    if (label === "") return null
    const normalizedLabel = normalizeLabel(label)
    const workspace = useWorkspaceStore.getState()
    if (workspace.user?.id !== user.id || workspace.activeWorkspaceId !== workspaceId) return null
    const existingTag = workspace.tags.find(
      (tag) => normalizeLabel(tag.label) === normalizedLabel,
    )
    if (existingTag) return existingTag

    // Share one create request across cards requesting the same new label so
    // every requesting card still receives the created tag or error cleanup.
    const pendingCreates = creatingTagLabelsRef.current
    const requestKey = JSON.stringify([user.id, workspaceId, normalizedLabel])
    const pendingCreate = pendingCreates.get(requestKey)
    if (pendingCreate) return pendingCreate

    clearMessages()
    setCreateTagPending(true)
    const request = (async () => {
      const response = await fetch("/api/tags", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: user.id, workspaceId, label }),
        signal: AbortSignal.timeout(BACKGROUND_WRITE_TIMEOUT_MS),
      })
      const data = await readJson<CreateTagResponse>(response)
      if (!isSameTaxonomyScope(user.id, workspaceId)) return null
      createdTagLabelsRef.current.set(data.tag.id, {
        userId: user.id,
        workspaceId,
        label: data.tag.label,
      })
      setTags((prev) => {
        const without = prev.filter((c) => c.id !== data.tag.id)
        return [...without, data.tag].sort((a, b) =>
          a.label.localeCompare(b.label, undefined, { sensitivity: "base" }),
        )
      })
      setStatusMessage(`Tag “${data.tag.label}” added.`)
      return data.tag
    })().finally(() => {
      pendingCreates.delete(requestKey)
      setCreateTagPending(pendingCreates.size > 0)
    })
    pendingCreates.set(requestKey, request)
    return request
  }

  recoverPrunedTagIdsRef.current = (tagIds) => {
    const currentUser = userRef.current
    const workspaceId = activeWorkspaceIdRef.current
    if (!currentUser || workspaceId === null) return Promise.resolve(null)
    const scopeKey = `${currentUser.id}:${workspaceId}`
    return recoverPrunedTagIds(tagIds, {
      userId: currentUser.id,
      workspaceId,
      createdTagLabels: createdTagLabelsRef.current,
      deletedTagIds: deletedTagIdsRef.current,
      deletingTagLabels: deletingTagLabelsRef.current.get(scopeKey),
      isSameScope: () => isSameTaxonomyScope(currentUser.id, workspaceId),
      fetchLiveTags: async () => {
        const response = await fetch(`/api/tags?workspaceId=${workspaceId}`, {
          cache: "no-store",
          signal: AbortSignal.timeout(BACKGROUND_WRITE_TIMEOUT_MS),
        })
        return (await readJson<{ tags: TagRecord[] }>(response)).tags
      },
      setTags,
      createTag: createWorkspaceTag,
    })
  }

  // `targetKey` is captured by the caller before this awaits. Without it, a tag
  // created in one note would land on whichever note happens to be active when
  // the request returns — which is now a different note, since switching no
  // longer blocks.
  const handleCreateTag = async (rawLabel: string, targetKey: OpenItemKey | null = activeKey) => {
    if (!user) {
      setErrorMessage("Sign in before adding tags.")
      return
    }
    const label = rawLabel.trim()
    if (label === "" || targetKey === null) {
      return
    }

    const target = useItemsAppStore.getState().openItems.find((entry) => entry.key === targetKey)
    if (!target) return
    const targetUid = target.uid
    const userId = user.id
    const workspaceId = activeWorkspaceId

    const finishPendingTag = (normalized: string, tagId: number | null) => {
      if (!isSameTaxonomyScope(userId, workspaceId)) return
      applyTaxonomyToOpenOrDetached(
        taxonomyTargetDeps(userId, workspaceId),
        targetKey,
        targetUid,
        (entry) => {
          const hadPending = entry.pendingTagLabels.some(
            (item) => normalizeLabel(item) === normalized,
          )
          const pendingTagLabels = entry.pendingTagLabels.filter(
            (item) => normalizeLabel(item) !== normalized,
          )
          if (tagId === null || !hadPending) return { pendingTagLabels }
          return {
            pendingTagLabels,
            form: {
              ...entry.form,
              selectedTagIds: entry.form.selectedTagIds.includes(tagId)
                ? entry.form.selectedTagIds
                : [...entry.form.selectedTagIds, tagId],
            },
          }
        },
        (record) => {
          const currentPending = record.pendingTagLabels ?? []
          const hadPending = currentPending.some((item) => normalizeLabel(item) === normalized)
          const pendingTagLabels = currentPending.filter(
            (item) => normalizeLabel(item) !== normalized,
          )
          if (tagId === null || !hadPending) return { ...record, pendingTagLabels }
          return {
            ...record,
            pendingTagLabels,
            form: {
              ...record.form,
              selectedTagIds: record.form.selectedTagIds.includes(tagId)
                ? record.form.selectedTagIds
                : [...record.form.selectedTagIds, tagId],
            },
          }
        },
      )
    }

    const normalizedLabel = normalizeLabel(label)
    const existingTag = tags.find((tag) => normalizeLabel(tag.label) === normalizedLabel)
    if (existingTag) {
      finishPendingTag(normalizedLabel, existingTag.id)
      return
    }

    await runTrackedTaxonomyForTarget(targetKey, targetUid, userId, workspaceId, async () => {
      try {
        const tag = await createWorkspaceTag(label)
        finishPendingTag(normalizedLabel, tag?.id ?? null)
        return true
      } catch (error) {
        finishPendingTag(normalizedLabel, null)
        setErrorMessage(getErrorMessage(error))
        return false
      }
    })
  }

  const createWorkspaceCategory = async (rawLabel: string): Promise<CategoryRecord | null> => {
    const workspaceId = activeWorkspaceId
    if (!user || workspaceId === null) throw new Error("Open a workspace before adding categories.")
    const label = rawLabel.trim()
    const nameError = getCategoryNameError(label)
    if (nameError) throw new Error(nameError)
    if (label === "") return null
    const workspace = useWorkspaceStore.getState()
    if (workspace.user?.id !== user.id || workspace.activeWorkspaceId !== workspaceId) return null
    const normalizedLabel = normalizeLabel(label)
    const existingCategory = workspace.categories.find(
      (category) => normalizeLabel(category.label) === normalizedLabel,
    )
    if (existingCategory) return existingCategory

    const pendingCreates = categoryCreatesRef.current
    const requestKey = JSON.stringify([user.id, workspaceId, normalizedLabel])
    const pendingCreate = pendingCreates.get(requestKey)
    if (pendingCreate) return pendingCreate

    clearMessages()
    setCreateCategoryPending(true)
    const request = (async () => {
      const response = await fetch("/api/categories", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId: user.id, workspaceId, label }),
        signal: AbortSignal.timeout(BACKGROUND_WRITE_TIMEOUT_MS),
      })
      const data = await readJson<CreateCategoryResponse>(response)
      if (
        useWorkspaceStore.getState().user?.id !== user.id ||
        useWorkspaceStore.getState().activeWorkspaceId !== workspaceId
      ) {
        return null
      }
      setCategories((prev) => upsertCategory(prev, data.category))
      setStatusMessage(`Category “${data.category.label}” added.`)
      return data.category
    })().finally(() => {
      pendingCreates.delete(requestKey)
      setCreateCategoryPending(pendingCreates.size > 0)
    })
    pendingCreates.set(requestKey, request)
    return request
  }

  const handleCreateCategory = async (
    rawLabel: string,
    targetKey: OpenItemKey | null = activeKey,
  ) => {
    if (targetKey === null) return
    const target = useItemsAppStore.getState().openItems.find((entry) => entry.key === targetKey)
    if (!target) return
    const targetUid = target.uid
    const userId = user?.id ?? null
    const workspaceId = activeWorkspaceId
    await runTrackedTaxonomyForTarget(targetKey, targetUid, userId, workspaceId, async () => {
      try {
        const category = await createWorkspaceCategory(rawLabel)
        if (!category) return true
        if (!isSameTaxonomyScope(userId, workspaceId)) return true
        applyTaxonomyToOpenOrDetached(
          taxonomyTargetDeps(userId, workspaceId),
          targetKey,
          targetUid,
          (entry) => ({
            form: {
              ...entry.form,
              selectedCategoryId: category.id,
              selectedSubcategoryId:
                entry.form.selectedCategoryId === category.id
                  ? entry.form.selectedSubcategoryId
                  : null,
            },
            categoryInputValue: category.label,
          }),
          (record) => ({
            ...record,
            form: {
              ...record.form,
              selectedCategoryId: category.id,
              selectedSubcategoryId:
                record.form.selectedCategoryId === category.id
                  ? record.form.selectedSubcategoryId
                  : null,
            },
          }),
        )
        return true
      } catch (error) {
        setErrorMessage(getErrorMessage(error))
        return false
      }
    })
  }

  const createWorkspaceSubcategory = async (categoryId: number | null, rawLabel: string) => {
    if (!user) return null
    const label = rawLabel.trim()
    const nameError = getCategoryNameError(label)
    if (nameError) throw new Error(nameError)
    if (!label) return null
    const category = useWorkspaceStore
      .getState()
      .categories.find((entry) => entry.id === categoryId)
    if (!category) throw new Error("Choose a category before adding a subcategory.")
    const existing = category.subcategories.find(
      (child) => normalizeLabel(child.label) === normalizeLabel(label),
    )
    if (existing) return existing.id
    clearMessages()
    setCreateCategoryPending(true)
    try {
      const response = await fetch("/api/categories", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: user.id,
          workspaceId: category.workspaceId,
          categoryId: category.id,
          label,
        }),
        signal: AbortSignal.timeout(BACKGROUND_WRITE_TIMEOUT_MS),
      })
      const data = await readJson<CreateCategoryResponse>(response)
      if (!data.subcategory) throw new Error("The subcategory was not created.")
      if (useWorkspaceStore.getState().activeWorkspaceId !== category.workspaceId) return null
      setCategories((current) => upsertCategory(current, data.category))
      setStatusMessage(`Subcategory “${data.subcategory.label}” added to “${data.category.label}”.`)
      return data.subcategory.id
    } finally {
      setCreateCategoryPending(false)
    }
  }

  const handleCreateSubcategory = async (
    rawLabel: string,
    targetKey: OpenItemKey | null = activeKey,
  ) => {
    if (targetKey === null) return
    const target = useItemsAppStore.getState().openItems.find((entry) => entry.key === targetKey)
    const categoryId = target?.form.selectedCategoryId
    if (!target || categoryId == null) return
    const targetUid = target.uid
    const userId = user?.id ?? null
    const workspaceId = activeWorkspaceId
    await runTrackedTaxonomyForTarget(targetKey, targetUid, userId, workspaceId, async () => {
      try {
        const subcategoryId = await createWorkspaceSubcategory(categoryId, rawLabel)
        if (subcategoryId === null) return true
        if (!isSameTaxonomyScope(userId, workspaceId)) return true
        applyTaxonomyToOpenOrDetached(
          taxonomyTargetDeps(userId, workspaceId),
          targetKey,
          targetUid,
          (entry) =>
            entry.form.selectedCategoryId === categoryId
              ? {
                  form: { ...entry.form, selectedSubcategoryId: subcategoryId },
                  categoryInputValue: filingLabel(useWorkspaceStore.getState().categories, {
                    categoryId,
                    subcategoryId,
                  }),
                }
              : {},
          (record) =>
            record.form.selectedCategoryId === categoryId
              ? {
                  ...record,
                  form: { ...record.form, selectedSubcategoryId: subcategoryId },
                }
              : null,
        )
        return true
      } catch (error) {
        setErrorMessage(getErrorMessage(error))
        return false
      }
    })
  }

  const resolveWorkspaceTag = async (rawLabel: string): Promise<TagRecord | null> => {
    if (!user) {
      setErrorMessage("Sign in before adding tags.")
      return null
    }
    const label = normalizeLabel(rawLabel)
    if (label === "") {
      return null
    }
    const existingTag = tags.find((tag) => normalizeLabel(tag.label) === normalizeLabel(label))
    if (existingTag) {
      return existingTag
    }

    const response = await fetch("/api/tags", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: user.id, workspaceId: activeWorkspaceId, label }),
    })
    const data = await readJson<CreateTagResponse>(response)
    setTags((prev) => {
      const without = prev.filter((tag) => tag.id !== data.tag.id)
      return [...without, data.tag].sort((a, b) =>
        a.label.localeCompare(b.label, undefined, { sensitivity: "base" }),
      )
    })
    return data.tag
  }

  /**
   * The stored item a list action should start from, or null when there is none left.
   * If the item is open with unsaved edits, those are saved first, so a change made
   * from a list never overwrites what the user typed. That save deletes the item when
   * the edit had emptied it, and then there is nothing for the list action to change.
   */
  const settleOpenEntryFor = async (item: ItemRecord): Promise<ItemRecord | null> => {
    const detached = [...detachedSavesRef.current].find(
      ([, snapshot]) => snapshot.itemId === item.id,
    )
    if (detached && !(await saveEntry(detached[0], "detached")))
      throw new Error("Couldn't save your changes to this item first. Try again.")
    const entry = useItemsAppStore.getState().openItems.find((open) => open.itemId === item.id)
    if (!entry || !isEntryDirty(entry) || !canSaveEntry(entry)) {
      return detached
        ? (useWorkspaceStore.getState().items.find((stored) => stored.id === item.id) ?? null)
        : item
    }
    if (!(await saveEntry(entry.key, "flush")))
      throw new Error("Couldn't save your changes to this item first. Try again.")
    return useWorkspaceStore.getState().items.find((stored) => stored.id === item.id) ?? null
  }

  /**
   * Change fields of a stored item from a list, without opening it. Writes to one
   * item run in the order they were asked for: a list keeps showing the item where it
   * was until its write lands, so a second change can start before the first is done.
   */
  const enqueueSidebarWrite = (itemId: number, action: () => Promise<ItemRecord | null>) => {
    const queue = listWritesByItemRef.current
    const previous = queue.get(itemId) ?? Promise.resolve()
    const write = previous.then(action)
    const settled = write.then(
      () => undefined,
      () => undefined,
    )
    queue.set(itemId, settled)
    void settled.then(() => {
      if (queue.get(itemId) === settled) queue.delete(itemId)
    })
    return write
  }

  const readItemForSidebarWrite = (listedItem: ItemRecord) => {
    const latest =
      useWorkspaceStore.getState().items.find((stored) => stored.id === listedItem.id) ?? listedItem
    return settleOpenEntryFor(latest)
  }

  const patchStoredItem = async (
    listedItem: ItemRecord,
    change: (current: ItemRecord) => StoredItemChange | Promise<StoredItemChange>,
  ) => {
    if (!user) return null
    const entry = useItemsAppStore
      .getState()
      .openItems.find((open) => open.itemId === listedItem.id)
    const sentForm = entry?.form ?? itemToFormState(listedItem)
    const settled = await readItemForSidebarWrite(listedItem)
    if (!settled) return null

    const key = entry?.key ?? itemEntryKey(settled.id)
    const write = async () => {
      const item =
        useWorkspaceStore.getState().items.find((stored) => stored.id === settled.id) ?? settled
      const changed = await change(item)
      if (changesNothing(item, changed)) return item
      const response = await fetch("/api/items", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: user.id,
          itemId: item.id,
          saveId: newPublicUid(),
          expectedRevision: item.revision,
          expectedTimeModified: item.timeModified,
          item: { workspaceId: activeWorkspaceId, ...changed },
        }),
      })
      const data = await readJson<{ item: ItemRecord }>(response)
      applyListWriteToEntry(data.item, changed, sentForm)
      mergeSavedItem(user.id, data.item)
      scheduleTaxonomyRefresh(user.id)
      return data.item
    }
    return runListWrite(key, saveInFlightRef.current, write, () => {
      if (queuedAutosaveKeysRef.current.delete(key)) void saveEntry(key, "autosave")
    })
  }

  /** Update both the open editor and drafts detached while the list write was pending. */
  const applyListWriteToEntry = (
    item: ItemRecord,
    changed: StoredItemChange,
    sentForm: TextCaptureFormState,
  ) => {
    const stored = itemToFormState(item)
    const baseline = {
      baseRevision: item.revision,
      baseTimeModified: item.timeModified,
      savedSignature: serializeItemDraft(item.id, stored),
    }
    for (const [key, pending] of detachedSavesRef.current) {
      if (pending.itemId !== item.id) continue
      detachedSavesRef.current.set(key, {
        ...pending,
        ...baseline,
        form: draftAfterListWrite(pending.form, stored, changed, sentForm),
      })
    }
    const entry = useItemsAppStore.getState().openItems.find((open) => open.itemId === item.id)
    if (!entry) return
    const form = isEntryDirty(entry)
      ? draftAfterListWrite(entry.form, stored, changed, sentForm)
      : stored
    const refiled = "categoryId" in changed || "subcategoryId" in changed
    patchEntry(entry.key, {
      ...baseline,
      form,
      ...(form.description !== entry.form.description
        ? { editorSessionId: entry.editorSessionId + 1 }
        : {}),
      ...(refiled
        ? {
            categoryInputValue: filingLabel(useWorkspaceStore.getState().categories, {
              categoryId: form.selectedCategoryId,
              subcategoryId: form.selectedSubcategoryId,
            }),
          }
        : {}),
    })
  }

  /** Register a write made from a list, so a session change waits for it to land. */
  const trackDirectWrite = (write: Promise<boolean>) => {
    directWritesRef.current.add(write)
    void write.finally(() => directWritesRef.current.delete(write))
    return write
  }

  const changeSidebarItem = (
    item: ItemRecord,
    change: (current: ItemRecord) => StoredItemChange | Promise<StoredItemChange>,
  ) => {
    clearMessages()
    return trackDirectWrite(
      enqueueSidebarWrite(item.id, () => patchStoredItem(item, change)).then(
        (stored) => stored !== null,
        async (error) => {
          if (
            user &&
            error instanceof RequestError &&
            (error.status === 409 || error.status === 404)
          ) {
            await loadItems(user.id, item.workspaceId).catch(() => undefined)
          }
          setErrorMessage(getErrorMessage(error))
          return false
        },
      ),
    )
  }

  const handleSetItemStatus = (item: ItemRecord, statusId: number | null) =>
    changeSidebarItem(item, () => ({ statusId }))

  const settlePendingItemWrites = useCallback(async () => {
    const settled = await Promise.allSettled([
      ...saveInFlightRef.current.values(),
      ...directWritesRef.current,
    ])
    if (settled.some((result) => result.status === "rejected" || result.value === false))
      throw new Error("An item could not be saved. Resolve the save error and try again.")
  }, [directWritesRef, saveInFlightRef])

  const prepareItemGroupAction = useCallback(
    async (signal?: AbortSignal) => {
      const userId = userRef.current?.id
      const workspaceId = activeWorkspaceIdRef.current
      if (taxonomyRefreshTimeoutRef.current !== null) {
        window.clearTimeout(taxonomyRefreshTimeoutRef.current)
        taxonomyRefreshTimeoutRef.current = null
      }
      // The modal pauses autosave and exit PATCHes. Settle pending toolbar
      // taxonomy callbacks and flush dirty stored items so the preview includes
      // their latest edits. New drafts stay local.
      const backgroundOk = await settleBackgroundWrites(backgroundWritesRef.current, signal)
      signal?.throwIfAborted()
      if (!backgroundOk)
        throw new Error("Save the pending note changes before changing this group.")
      await settlePendingItemWrites()
      signal?.throwIfAborted()
      if (userRef.current?.id !== userId || activeWorkspaceIdRef.current !== workspaceId)
        throw new Error("The active workspace changed. Reopen the group action.")
      const entries = collectSessionFlushEntries(
        useItemsAppStore.getState().openItems,
        isEntryDirty,
        canSaveEntry,
      ).filter((entry) => entry.itemId !== null)
      const detached = [...detachedSavesRef.current].filter(([, entry]) => entry.itemId !== null)
      const saved = await Promise.all([
        ...entries.map((entry) => saveEntry(entry.key, "flush")),
        ...detached.map(([key]) => saveEntry(key, "flush")),
      ])
      signal?.throwIfAborted()
      if (saved.some((value) => !value))
        throw new Error("Save the pending note changes before changing this group.")
      persistOpenItemsRef.current()
    },
    [
      activeWorkspaceIdRef,
      backgroundWritesRef,
      detachedSavesRef,
      persistOpenItemsRef,
      saveEntry,
      settlePendingItemWrites,
      taxonomyRefreshTimeoutRef,
      userRef,
    ],
  )

  const refreshAfterWorkspaceCleanup = useCallback(
    async (userId: number, workspaceId: number, destinationId?: number, signal?: AbortSignal) => {
      const requestId = ++latestCleanupRefreshRef.current
      const beforeItems = useWorkspaceStore.getState().items
      const beforeTags = useWorkspaceStore.getState().tags
      const isCurrent = () =>
        requestId === latestCleanupRefreshRef.current &&
        userRef.current?.id === userId &&
        activeWorkspaceIdRef.current === workspaceId
      let data: BootstrapResponse
      try {
        data = await readJson<BootstrapResponse>(
          await fetch(`/api/bootstrap?workspaceId=${destinationId ?? workspaceId}`, {
            cache: "no-store",
            signal,
          }),
        )
      } catch (error) {
        if (isCurrent()) throw error
        return
      }
      if (signal?.aborted || !isCurrent() || data.user.id !== userId) return

      const store = useItemsAppStore.getState()
      const nextItems =
        data.activeWorkspaceId === workspaceId
          ? mergeStartupItems(beforeItems, useWorkspaceStore.getState().items, data.items)
          : data.items
      const nextTags =
        data.activeWorkspaceId === workspaceId
          ? mergeStartupTags(beforeTags, useWorkspaceStore.getState().tags, data.tags)
          : data.tags
      if (!nextTags.some(({ id }) => id === store.selectedTagId)) store.setSelectedTagId(null)
      setWorkspaces(data.workspaces)
      setItems(nextItems)
      setCategories(data.categories)
      setTags(nextTags)
      setStatuses(data.statuses)
      if (data.activeWorkspaceId !== workspaceId) {
        const drafts = stateWithDetachedSaves(store, detachedSavesRef.current).openItems.filter(
          (entry) => entry.itemId === null && !isEmptyDraft(entry),
        )
        detachedSavesRef.current.clear()
        groupDeferredSaveKeysRef.current.clear()
        queuedAutosaveKeysRef.current.clear()
        activeWorkspaceIdRef.current = data.activeWorkspaceId
        setActiveWorkspaceId(data.activeWorkspaceId)
        store.setSearchQuery("")
        setSearchResults([])
        store.replaceOpenItems(createEmptyOpenItemsState())
        rehydrateOpenItems(userId, {
          workspaceId: data.activeWorkspaceId,
          itemList: nextItems,
          categoryList: data.categories,
          statusList: data.statuses,
          tagList: nextTags,
          pendingMerge: false,
          force: true,
          carriedDrafts: drafts,
        })
        if (useItemsAppStore.getState().openItems.length === 0) openDraftEntry()
        setUserPreferences((previous) => ({
          ...previous,
          notesApp: {
            ...(isPreferencesObject(previous.notesApp) ? previous.notesApp : {}),
            currentWorkspaceId: data.activeWorkspaceId,
          },
        }))
      }
      remapEntriesAfterCategoryChange(nextItems, data.categories, data.statuses, nextTags)
      persistOpenItemsRef.current()
      writeItemsCache({ userId, ...data, items: nextItems, tags: nextTags })
    },
    [
      activeWorkspaceIdRef,
      detachedSavesRef,
      groupDeferredSaveKeysRef,
      openDraftEntry,
      persistOpenItemsRef,
      queuedAutosaveKeysRef,
      rehydrateOpenItems,
      remapEntriesAfterCategoryChange,
      setActiveWorkspaceId,
      setCategories,
      setItems,
      setSearchResults,
      setStatuses,
      setTags,
      setUserPreferences,
      setWorkspaces,
      userRef,
    ],
  )

  const applyItemGroupAction = useCallback(
    async (result: ItemGroupActionResponse, signal?: AbortSignal) => {
      const currentUser = userRef.current
      const workspaceId = activeWorkspaceIdRef.current
      if (!currentUser || workspaceId === null) return
      const departed = new Set([...result.deletedItemIds, ...(result.workspaceMove?.itemIds ?? [])])
      for (const id of departed) closeEntriesForItemInStore(id)
      for (const [key, entry] of detachedSavesRef.current) {
        if (entry.itemId !== null && departed.has(entry.itemId)) {
          detachedSavesRef.current.delete(key)
          queuedAutosaveKeysRef.current.delete(key)
          groupDeferredSaveKeysRef.current.delete(key)
        }
      }
      const latestItems = applyItemGroupResult(itemsRef.current, result)
      const previousCategories = categoriesRef.current
      const latestCategories = applyItemGroupResultToCategories(previousCategories, result)
      // An entry the server has not saved follows the group it was being filed in.
      const refile = (form: TextCaptureFormState): TextCaptureFormState => {
        const filing = existingFiling(
          latestCategories,
          refileAfterGroupResult(previousCategories, result, {
            categoryId: form.selectedCategoryId,
            subcategoryId: form.selectedSubcategoryId,
          }),
        )
        return isSameFiling(filing, {
          categoryId: form.selectedCategoryId,
          subcategoryId: form.selectedSubcategoryId,
        })
          ? form
          : {
              ...form,
              selectedCategoryId: filing.categoryId,
              selectedSubcategoryId: filing.subcategoryId,
            }
      }
      for (const [key, entry] of detachedSavesRef.current)
        detachedSavesRef.current.set(key, { ...entry, form: refile(entry.form) })
      patchEveryEntry((entry) => {
        if (entry.itemId !== null) return {}
        const form = refile(entry.form)
        return form === entry.form ? {} : { form }
      })
      setItems(latestItems)
      setCategories(latestCategories)
      updateItemsCacheList(currentUser.id, workspaceId, "items", latestItems)
      updateItemsCacheList(currentUser.id, workspaceId, "categories", latestCategories)
      setSearchResults((previous) =>
        previous
          .filter(({ item }) => !departed.has(item.id))
          .map((entry) => ({
            ...entry,
            item: result.items.find((item) => item.id === entry.item.id) ?? entry.item,
          })),
      )
      remapEntriesAfterCategoryChange(latestItems, latestCategories, statuses, tagsRef.current)
      persistOpenItemsRef.current()
      setStatusMessage(
        result.workspaceMove
          ? `Moved ${result.workspaceMove.itemIds.length === 1 ? "1 item" : `${result.workspaceMove.itemIds.length} items`} to another workspace.`
          : result.deletedItemIds.length
            ? `Deleted ${result.deletedItemIds.length} items.`
            : "Categories updated.",
      )
      // The committed result is already applied. A failed count/search refresh
      // must never leave a completed destructive action available to replay.
      try {
        if (result.cleanup) {
          await refreshAfterWorkspaceCleanup(
            currentUser.id,
            workspaceId,
            result.cleanup.workspaceRemoved
              ? result.workspaceMove?.destinationWorkspaceId
              : undefined,
            signal,
          )
        } else {
          await refreshResults(currentUser.id)
        }
      } catch (error) {
        if (!signal?.aborted) setErrorMessage(`The change was saved. ${getErrorMessage(error)}`)
      }
    },
    [
      activeWorkspaceIdRef,
      categoriesRef,
      closeEntriesForItemInStore,
      detachedSavesRef,
      groupDeferredSaveKeysRef,
      itemsRef,
      patchEveryEntry,
      persistOpenItemsRef,
      queuedAutosaveKeysRef,
      refreshAfterWorkspaceCleanup,
      refreshResults,
      remapEntriesAfterCategoryChange,
      setCategories,
      setErrorMessage,
      setItems,
      setSearchResults,
      setStatusMessage,
      statuses,
      tagsRef,
      userRef,
    ],
  )

  const openEditTag = (tag: TagRecord) => {
    clearMessages()
    setEditingTag(tag)
    setEditTagLabel(tag.label)
  }

  const closeEditTag = () => {
    setEditingTag(null)
    setEditTagLabel("")
  }

  const handleSaveTag = async () => {
    if (!user || !editingTag) return
    const label = editTagLabel.trim()
    if (label === "" || label === editingTag.label) {
      closeEditTag()
      return
    }
    clearMessages()
    setEditTagPending(true)
    try {
      const response = await fetch("/api/tags", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: user.id,
          workspaceId: activeWorkspaceId,
          tagId: editingTag.id,
          label,
        }),
      })
      const data = await readJson<UpdateTagResponse>(response)
      setTags((prev) =>
        prev
          .map((c) => (c.id === data.tag.id ? data.tag : c))
          .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" })),
      )
      await loadItems(user.id)
      setStatusMessage(`Tag renamed to “${data.tag.label}”.`)
      closeEditTag()
    } catch (error) {
      setErrorMessage(getErrorMessage(error))
    } finally {
      setEditTagPending(false)
    }
  }

  const performDeleteTag = async (tag: TagRecord) => {
    const workspaceId = activeWorkspaceId
    if (!user || workspaceId === null) return
    clearMessages()
    setDeleteTagPending(true)
    const scopeKey = `${user.id}:${workspaceId}`
    const normalizedLabel = normalizeLabel(tag.label)
    let activeDeleting = deletingTagLabelsRef.current.get(scopeKey)
    if (!activeDeleting) {
      activeDeleting = new Set<string>()
      deletingTagLabelsRef.current.set(scopeKey, activeDeleting)
    }
    activeDeleting.add(normalizedLabel)
    deletedTagIdsRef.current.add(tag.id)
    const forgottenIds = forgetDeletedTagLabel(
      createdTagLabelsRef.current,
      user.id,
      workspaceId,
      tag.label,
    )
    for (const id of forgottenIds) deletedTagIdsRef.current.add(id)
    try {
      const response = await fetch("/api/tags", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: user.id,
          workspaceId,
          tagId: tag.id,
        }),
      })
      const data = await readJson<DeleteTagResponse>(response)
      setTags((prev) => prev.filter((c) => c.id !== tag.id))
      if (selectedTagId === tag.id) {
        setSelectedTagId(null)
      }
      const idsToPrune = new Set<number>([tag.id, ...forgottenIds])
      pruneDeletedTagsFromDetachedSaves(
        detachedSavesRef.current,
        pendingTaxonomyByUidRef.current,
        idsToPrune,
        () => persistOpenItemsRef.current(),
      )
      await refreshResults(user.id)
      setStatusMessage(
        data.deletedLinks === 0
          ? `Tag “${tag.label}” deleted.`
          : `Tag “${tag.label}” deleted (removed from ${data.deletedLinks} ${
              data.deletedLinks === 1 ? "note" : "notes"
            }).`,
      )
      setDeletingTag(null)
    } catch (error) {
      deletedTagIdsRef.current.delete(tag.id)
      setErrorMessage(getErrorMessage(error))
    } finally {
      activeDeleting.delete(normalizedLabel)
      if (activeDeleting.size === 0) deletingTagLabelsRef.current.delete(scopeKey)
      setDeleteTagPending(false)
    }
  }

  const openDeleteTag = (tag: TagRecord) => {
    clearMessages()
    if (tag.id === fallbackTagId) {
      setErrorMessage("The default tag cannot be deleted.")
      return
    }
    if (tag.itemCount === 0) {
      void performDeleteTag(tag)
    } else {
      setDeletingTag(tag)
    }
  }

  const closeDeleteTag = () => {
    setDeletingTag(null)
  }

  const handleConfirmDeleteTag = async () => {
    if (!deletingTag) return
    await performDeleteTag(deletingTag)
  }

  /**
   * Store a time block from the time view's form: a new item, or the block, text, and
   * filing of an existing one. Like a list action it writes directly, after saving any
   * open edits to the item, and names the version it changes so it cannot write over
   * a change made elsewhere. Returns the stored item, or null with a message shown.
   */
  const handleSaveTimeBlock = (
    existing: ItemRecord | null,
    values: {
      /** Both ends, or both null to take the block off an item that keeps its text. */
      timeStart: string | null
      timeEnd: string | null
      description: string
      categoryId: number | null
      /** The subcategory of a new block. An existing item keeps its own within its category. */
      subcategoryId?: number | null
      /** Names the item a create stores, so repeating the create stores it once. */
      uid: string
    },
  ): Promise<ItemRecord | null> => {
    const workspaceId = activeWorkspaceId
    if (!user || workspaceId === null) return Promise.resolve(null)
    const userId = user.id
    clearMessages()
    const send = async (current: ItemRecord | null) => {
      const stored = current ? storedItemFields(current) : null
      // A category the form did not change gives way to the stored one, which an open
      // entry's saved edits may have moved since the form opened.
      const categoryId =
        stored !== null && values.categoryId === (existing?.category?.id ?? null)
          ? stored.categoryId
          : values.categoryId
      const keepsFiling = stored !== null && stored.categoryId === categoryId
      // The open entry's newer text was saved when `current` was read; the form's copy is
      // older unless the user changed it here.
      const description =
        current && values.description === (existing?.description ?? "")
          ? (current.description ?? "")
          : values.description
      if (stored?.statusId != null && description.trim() === "")
        throw new Error("A task needs text. Remove its status before clearing the text.")
      const itemFields = {
        categoryId,
        subcategoryId: keepsFiling ? stored.subcategoryId : (values.subcategoryId ?? null),
        description,
        timeStart: values.timeStart,
        timeEnd: values.timeEnd,
      }
      const change = current
        ? Object.fromEntries(
            differingItemFields(itemFields, current).map((field) => [
              field,
              itemFields[field as keyof typeof itemFields],
            ]),
          )
        : { ...itemFields, uid: values.uid }
      if (current && !Object.keys(change).length) return current
      if (current && ("timeStart" in change || "timeEnd" in change))
        Object.assign(change, { timeStart: values.timeStart, timeEnd: values.timeEnd })
      if (current && ("categoryId" in change || "subcategoryId" in change))
        Object.assign(change, { categoryId, subcategoryId: itemFields.subcategoryId })
      const operation = {
        ...(current
          ? {
              itemId: current.id,
              expectedRevision: current.revision,
              expectedTimeModified: current.timeModified,
            }
          : {}),
        item: { workspaceId, ...change },
      }
      const journalKey = `notes-time-save:${userId}:${workspaceId}:${values.uid}`
      const saveId = timeSaveAttempts.begin(journalKey, current ? "PATCH" : "POST", operation)
      const body = JSON.stringify({ userId, ...operation, saveId })
      const response = await fetch("/api/items", {
        method: current ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        // The form's values exist nowhere else, so a request that fits the browser's
        // keepalive limit outlives a closing page.
        keepalive: new Blob([body]).size < KEEPALIVE_BODY_LIMIT,
        body,
      })
      const data = await readJson<{ item: ItemRecord }>(response)
      // A repeated create answers 200 with the item an earlier attempt stored and writes
      // nothing, so this attempt's values are sent to that item.
      if (
        !current &&
        response.status === 200 &&
        differingItemFields(itemFields, data.item).length
      ) {
        if (!timeSaveAttempts.owns(journalKey, data.item.lastSaveId))
          throw new Error(
            "This time block has a newer saved version. Open it to compare before saving.",
          )
        return send(data.item)
      }
      timeSaveAttempts.clear(journalKey)
      mergeSavedItem(userId, data.item)
      // An open entry edited since it was read keeps those edits and takes the block
      // and the filing this write stored, with the stored item as its new baseline.
      const entry = useItemsAppStore
        .getState()
        .openItems.find((open) => open.itemId === data.item.id)
      if (entry && isEntryDirty(entry)) {
        patchEntry(entry.key, {
          form: {
            ...entry.form,
            ...timePart.fromItem(data.item),
            ...filingPart.fromItem(data.item),
          },
          baseRevision: data.item.revision,
          baseTimeModified: data.item.timeModified,
          savedSignature: serializeItemDraft(data.item.id, itemToFormState(data.item)),
          categoryInputValue: itemFilingLabel(data.item),
        })
      } else {
        applyServerItemToEntry(data.item)
      }
      scheduleTaxonomyRefresh(userId)
      return data.item
    }
    const write = existing
      ? enqueueSidebarWrite(existing.id, async () => {
          const current = await readItemForSidebarWrite(existing)
          if (!current) throw new Error("This item is no longer here.")
          return send(current)
        })
      : send(null)
    return trackDirectWrite(
      write.then(
        () => true,
        async (error) => {
          // The item changed or was deleted elsewhere. Loading the items lets a second
          // Save start from what is stored instead of failing the same way.
          if (error instanceof RequestError && (error.status === 409 || error.status === 404)) {
            await loadItems(userId).catch(() => undefined)
            setErrorMessage(
              error.status === 404
                ? "This item was deleted elsewhere."
                : "This item changed elsewhere. Check it, then save again.",
            )
          } else {
            setErrorMessage(getErrorMessage(error))
          }
          return false
        },
      ),
    ).then(async (stored) => (stored ? await write : null))
  }

  /**
   * A restored item joins the lists of its workspace. The restore may have created that
   * workspace and the item's vocabulary again, so both are loaded afresh.
   */
  const handleItemRestored = (item: ItemRecord) => {
    if (!user) return
    const userId = user.id
    mergeSavedItem(userId, item)
    scheduleTaxonomyRefresh(userId)
    setStatusMessage(
      item.workspaceId === activeWorkspaceIdRef.current
        ? "Item restored."
        : "Item restored to its workspace.",
    )
    void (async () => {
      try {
        const data = await readJson<{ workspaces: WorkspaceRecord[] }>(
          await fetch("/api/workspaces", { cache: "no-store" }),
        )
        if (userRef.current?.id === userId) setWorkspaces(data.workspaces)
      } catch {
        // The workspace list is refreshed by the next load.
      }
    })()
  }

  /** Moves an item to the trash. Resolves true once it is deleted, false otherwise. */
  const handleDeleteItem = async (itemId: number): Promise<boolean> => {
    const workspaceId = activeWorkspaceId
    if (!user || workspaceId === null) return false
    clearMessages()
    setDeletingItemId(itemId)
    try {
      const deleted = await runTrackedDelete(
        itemId,
        {
          backgroundWrites: backgroundWritesRef.current,
          pendingDeletes: pendingDeletesByItemRef.current,
          detachedSaves: detachedSavesRef.current,
          isSameScope: () =>
            userRef.current?.id === user.id && activeWorkspaceIdRef.current === workspaceId,
          saveEntry,
          onError: (error) => setErrorMessage(getErrorMessage(error)),
        },
        async (markRequested) => {
          await settlePendingItemWrites()
          if (userRef.current?.id !== user.id || activeWorkspaceIdRef.current !== workspaceId)
            return false
          markRequested()
          const response = await fetch("/api/items", {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ userId: user.id, itemId, workspaceId }),
            signal: AbortSignal.timeout(BACKGROUND_WRITE_TIMEOUT_MS),
          })
          await readJson<{ ok: true }>(response)
          if (userRef.current?.id !== user.id || activeWorkspaceIdRef.current !== workspaceId)
            return true
          closeEntriesForItemInStore(itemId)
          for (const [key, entry] of detachedSavesRef.current) {
            if (entry.itemId !== itemId) continue
            detachedSavesRef.current.delete(key)
            queuedAutosaveKeysRef.current.delete(key)
            groupDeferredSaveKeysRef.current.delete(key)
          }
          const latestItems = itemsRef.current.filter(({ id }) => id !== itemId)
          setItems(latestItems)
          updateItemsCacheList(user.id, workspaceId, "items", latestItems)
          setSearchResults((previous) => previous.filter(({ item }) => item.id !== itemId))
          persistOpenItemsRef.current()
          setStatusMessage("Item moved to the trash.")
          return true
        },
      )
      if (deleted && userRef.current?.id === user.id && activeWorkspaceIdRef.current === workspaceId) {
        await refreshAfterWorkspaceCleanup(user.id, workspaceId).catch((error) =>
          setErrorMessage(`The item was deleted. ${getErrorMessage(error)}`),
        )
      }
      return deleted
    } finally {
      setDeletingItemId(null)
    }
  }

  return {
    handleTagValuesChange,
    handleCreateStatus,
    handleOpenItemFromResults,
    handleAddItemForCategory,
    handleAddItemForTag,
    handleSelectFiling,
    handleSelectSubcategory,
    handleSelectStatus,
    handleCreateTag,
    createWorkspaceCategory,
    handleCreateCategory,
    handleCreateSubcategory,
    createWorkspaceSubcategory,
    createWorkspaceStatus,
    resolveWorkspaceTag,
    changeSidebarItem,
    handleSetItemStatus,
    prepareItemGroupAction,
    applyItemGroupAction,
    openEditTag,
    closeEditTag,
    handleSaveTag,
    performDeleteTag,
    openDeleteTag,
    closeDeleteTag,
    handleConfirmDeleteTag,
    handleDeleteItem,
    handleItemRestored,
    handleSaveTimeBlock,
  }
}

export type TaxonomyActionsOutput = ReturnType<typeof useTaxonomyActions>
