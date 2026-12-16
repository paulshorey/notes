import type { ItemKindKey } from "@lib/db-items/contracts/item-kinds"
import { isBlankItemDraft } from "@/capabilities/draftParts"
import { serializeItemDraft } from "@/lib/itemDraft"
import { newPublicUid } from "@/lib/publicUid"
import { DEFAULT_VIEW_KIND } from "@/views/registry"
import type { ItemRecord } from "@lib/db-items"
import { itemFilingLabel } from "@/lib/itemFiling"
import {
  createDefaultTextCaptureForm,
  itemToFormState,
  type TextCaptureFormState,
  type ItemSaveStatus,
} from "@/types/items"

/**
 * Stable identity for an open entry: `note:${id}` once persisted, `draft:${n}`
 * before that. Identity is deliberately not the note id, because a new note's
 * id changes from null to a real value on its first save and the editor is
 * keyed on this — remounting CodeMirror mid-typing would lose the cursor.
 */
export type OpenItemKey = string

/**
 * Where an entry is stored. An alias rather than a bare `number` so the shape
 * of an address is stated in one place.
 */
export type ItemRef = number

export interface OpenItemEntry {
  key: OpenItemKey
  /** null while this entry is a new note that has never been persisted. */
  itemId: ItemRef | null
  /**
   * The item's public uid. A new entry chooses its own and its create carries it, so
   * a create that is sent again finds the item the first one stored.
   */
  uid: string
  /** The revision acknowledged by this draft. Absent in older snapshots. */
  baseRevision?: number | null
  needsReconcile?: boolean
  /** An absent unconfirmed create can be checked again on visibility or reload. */
  deferredCreateLookup?: boolean
  conflict?: ItemRecord | null
  baseTimeModified: string | null
  /** Live in-memory draft. */
  form: TextCaptureFormState
  /**
   * The view this entry was last opened in. While the entry is a never-saved draft,
   * that view decides whether an item is created from it (`entrySaveAction`).
   */
  view: ItemKindKey
  /** Signature of what was last successfully persisted, for the dirty check. */
  savedSignature: string | null
  saveStatus: ItemSaveStatus
  /** Bumped to force the editor to remount within the same entry. */
  editorSessionId: number
  categoryInputValue: string
  pendingTagLabels: string[]
  /** In-flight toolbar category/subcategory/status/tag creates targeting this entry. */
  pendingTaxonomyCount?: number
  /** Search term to scroll to and highlight; cleared once it has fired. */
  revealText: string | null
  autofocus: boolean
  openedAt: number
  lastActivatedAt: number
}

export interface OpenItemsState {
  /** Stack-ordered (newest opened first); activeKey may sit at any index. */
  openItems: OpenItemEntry[]
  activeKey: OpenItemKey | null
  /** Visit history, most recent last. Bounded to `cap * 2`. */
  backStack: OpenItemKey[]
  nextDraftSequence: number
}

export interface OpenItemsResult {
  state: OpenItemsState
  removed: OpenItemEntry[]
}

export const MAX_OPEN_ITEMS_DEFAULT = 10
export const MAX_OPEN_ITEMS_MIN = 1
export const MAX_OPEN_ITEMS_MAX = 25

export const clampMaxOpenItems = (value: number): number => {
  if (!Number.isFinite(value)) return MAX_OPEN_ITEMS_DEFAULT
  return Math.round(Math.min(Math.max(value, MAX_OPEN_ITEMS_MIN), MAX_OPEN_ITEMS_MAX))
}

export const itemEntryKey = (itemId: ItemRef): OpenItemKey => `note:${itemId}`

export const createEmptyOpenItemsState = (): OpenItemsState => ({
  openItems: [],
  activeKey: null,
  backStack: [],
  nextDraftSequence: 0,
})

export const findEntry = (state: OpenItemsState, key: OpenItemKey | null): OpenItemEntry | null =>
  key === null ? null : (state.openItems.find((entry) => entry.key === key) ?? null)

export const findEntryByItemId = (state: OpenItemsState, itemId: ItemRef): OpenItemEntry | null =>
  state.openItems.find((entry) => entry.itemId === itemId) ?? null

export const findEntryForItem = (
  state: Pick<OpenItemsState, "openItems">,
  item: Pick<ItemRecord, "id" | "uid">,
): OpenItemEntry | null =>
  state.openItems.find((entry) => entry.itemId === item.id) ??
  state.openItems.find((entry) => entry.uid === item.uid) ??
  null

export const getActiveEntry = (state: OpenItemsState): OpenItemEntry | null =>
  findEntry(state, state.activeKey)

/**
 * The entry `goBack` would activate, or null when the stack has no survivors.
 * Used to label and disable the back button.
 */
export const getBackTarget = (state: OpenItemsState): OpenItemEntry | null => {
  for (let index = state.backStack.length - 1; index >= 0; index -= 1) {
    const entry = findEntry(state, state.backStack[index] ?? null)
    if (entry && entry.key !== state.activeKey) return entry
  }
  return null
}

export const isEntryDirty = (
  entry: OpenItemEntry,
  signature: (entry: OpenItemEntry) => string,
): boolean => signature(entry) !== entry.savedSignature

const hasUnsettledWrite = (entry: OpenItemEntry): boolean =>
  entry.saveStatus === "saving" ||
  entry.saveStatus === "error" ||
  Boolean(entry.pendingTaxonomyCount) ||
  Boolean(entry.needsReconcile) ||
  Boolean(entry.deferredCreateLookup) ||
  Boolean(entry.conflict)

/**
 * An unsaved entry the user has not put anything into and that has no
 * unsettled write, reconciliation, or conflict. Used to skip creating
 * redundant drafts and to discard abandoned ones.
 */
export const isEmptyDraft = (entry: OpenItemEntry): boolean =>
  entry.itemId === null &&
  entry.pendingTagLabels.length === 0 &&
  !hasUnsettledWrite(entry) &&
  isBlankItemDraft(entry.form)

const createEntry = (
  key: OpenItemKey,
  values: Partial<OpenItemEntry> & { form: TextCaptureFormState },
): OpenItemEntry => {
  const now = Date.now()
  return {
    key,
    itemId: null,
    uid: newPublicUid(),
    baseTimeModified: null,
    savedSignature: null,
    saveStatus: "idle",
    editorSessionId: 0,
    categoryInputValue: "",
    pendingTagLabels: [],
    revealText: null,
    autofocus: true,
    openedAt: now,
    lastActivatedAt: now,
    view: DEFAULT_VIEW_KIND,
    ...values,
  }
}

/** Hand the active entry to a view, so that view decides whether its draft is created. */
export const claimActiveEntry = (state: OpenItemsState, view: ItemKindKey): OpenItemsState => {
  const active = getActiveEntry(state)
  if (!active || active.view === view) return state
  return {
    ...state,
    openItems: state.openItems.map((entry) => (entry === active ? { ...entry, view } : entry)),
  }
}

const boundBackStack = (backStack: OpenItemKey[], cap: number): OpenItemKey[] => {
  const limit = Math.max(cap, MAX_OPEN_ITEMS_MIN) * 2
  return backStack.length <= limit ? backStack : backStack.slice(backStack.length - limit)
}

const nextActivatedAt = (state: OpenItemsState): number => {
  let latest = Date.now()
  for (const entry of state.openItems) {
    if (entry.lastActivatedAt >= latest) latest = entry.lastActivatedAt + 1
  }
  return latest
}

/** A pending search reveal belongs to one activation of the ring. */
const entriesAfterActivation = (
  entries: OpenItemEntry[],
  key: OpenItemKey,
  activatedAt: number,
): OpenItemEntry[] =>
  entries.map((entry) => {
    if (entry.key === key) return { ...entry, lastActivatedAt: activatedAt, revealText: null }
    return entry.revealText ? { ...entry, revealText: null } : entry
  })

/**
 * Make `key` active in place without reordering the stack, record the outgoing
 * entry on the back stack, and update its recency timestamp for LRU eviction.
 * Does not evict: callers that add an entry must activate before evicting,
 * since eviction protects whichever entry is active.
 */
export const activate = (
  state: OpenItemsState,
  key: OpenItemKey,
  cap: number = MAX_OPEN_ITEMS_DEFAULT,
  options: { discardEmptyOutgoing?: boolean } = {},
): OpenItemsState => {
  const entry = findEntry(state, key)
  if (!entry) return state
  const activatedAt = nextActivatedAt(state)
  if (state.activeKey === key) {
    return {
      ...state,
      openItems: entriesAfterActivation(state.openItems, key, activatedAt),
    }
  }

  // An untouched draft the user is walking away from is noise: it would sit in
  // the recent list forever and push real notes out of the ring. Nothing is
  // lost, since by definition it has no content. In-stack focus keeps it in
  // place so cards below it do not jump under the user's pointer.
  const outgoing = getActiveEntry(state)
  const discardOutgoing =
    (options.discardEmptyOutgoing ?? true) && outgoing !== null && isEmptyDraft(outgoing)

  const backStack =
    state.activeKey === null || discardOutgoing
      ? state.backStack
      : [...state.backStack, state.activeKey]

  const retained = discardOutgoing
    ? state.openItems.filter((item) => item.key !== outgoing.key)
    : state.openItems
  const openItems = entriesAfterActivation(retained, key, activatedAt)

  // Invariant: the back stack holds where you have *been*, so it never
  // contains the entry you are on now.
  const prunedBackStack = backStack.filter(
    (item) => item !== key && (!discardOutgoing || item !== outgoing.key),
  )

  return {
    ...state,
    openItems,
    activeKey: key,
    backStack: boundBackStack(prunedBackStack, cap),
  }
}

/**
 * Drop least-recently-used entries until the cap is met. Only the active entry
 * is protected — protecting the back target too can make the cap unenforceable
 * when the back target is the only candidate, and `goBack` already skips keys
 * that no longer exist.
 */
export const evictToCap = (state: OpenItemsState, cap: number): OpenItemsResult => {
  const limit = Math.max(cap, MAX_OPEN_ITEMS_MIN)
  if (state.openItems.length <= limit) return { state, removed: [] }

  const kept = [...state.openItems]
  const removed: OpenItemEntry[] = []

  while (kept.length > limit) {
    let evictIndex = -1
    for (let index = kept.length - 1; index >= 0; index -= 1) {
      const candidate = kept[index]
      if (!candidate || candidate.key === state.activeKey) continue
      if (evictIndex === -1 || candidate.lastActivatedAt < kept[evictIndex]!.lastActivatedAt) {
        evictIndex = index
      }
    }
    if (evictIndex === -1) break
    const [dropped] = kept.splice(evictIndex, 1)
    if (dropped) removed.push(dropped)
  }

  if (removed.length === 0) return { state, removed: [] }

  const removedKeys = new Set(removed.map((entry) => entry.key))
  return {
    state: {
      ...state,
      openItems: kept,
      backStack: state.backStack.filter((key) => !removedKeys.has(key)),
    },
    removed,
  }
}

const insertActivateEvict = (
  state: OpenItemsState,
  entry: OpenItemEntry,
  cap: number,
): OpenItemsResult => {
  const withEntry: OpenItemsState = {
    ...state,
    openItems: [entry, ...state.openItems],
  }
  // Order matters: activating first makes the incoming entry the protected one,
  // so the outgoing entry becomes the eviction candidate. Evicting first would
  // protect the outgoing entry and, at cap 1, leave nothing droppable.
  return evictToCap(activate(withEntry, entry.key, cap), cap)
}

export const openExistingItem = (
  state: OpenItemsState,
  item: ItemRecord,
  cap: number = MAX_OPEN_ITEMS_DEFAULT,
  options: { discardEmptyOutgoing?: boolean } = {},
): OpenItemsResult => {
  const existing = findEntryForItem(state, item)
  if (existing) {
    // Keep the in-memory draft; the entry is the source of truth while open.
    return { state: activate(state, existing.key, cap, options), removed: [] }
  }

  const form = itemToFormState(item)
  const entry = createEntry(itemEntryKey(item.id), {
    itemId: item.id,
    uid: item.uid,
    baseRevision: item.revision,
    baseTimeModified: item.timeModified,
    form,
    // The entry starts as what is stored. Without this it would read as edited and be
    // saved back unchanged, which also marks the item as just modified.
    savedSignature: serializeItemDraft(item.id, form),
    categoryInputValue: itemFilingLabel(item),
  })

  return insertActivateEvict(state, entry, cap)
}

export const openNewDraft = (
  state: OpenItemsState,
  options: {
    categoryId?: number | null
    subcategoryId?: number | null
    statusId?: number | null
    tagIds?: number[]
    categoryLabel?: string
  } = {},
  cap: number = MAX_OPEN_ITEMS_DEFAULT,
): OpenItemsResult => {
  const top = state.openItems[0]
  const reusable = top && isEmptyDraft(top) ? top : null

  // Reusing a safe untouched draft already at the top keeps repeated `+`
  // presses from pushing real notes out of the ring while ensuring newly
  // added notes never jump down the stack.
  if (reusable) {
    const activatedAt = nextActivatedAt(state)
    const baseForm =
      state.activeKey === reusable.key ? reusable.form : createDefaultTextCaptureForm()
    const reused: OpenItemEntry = {
      ...reusable,
      form: {
        ...baseForm,
        selectedCategoryId: options.categoryId ?? null,
        selectedSubcategoryId: options.categoryId == null ? null : (options.subcategoryId ?? null),
        selectedStatusId:
          options.statusId === undefined ? baseForm.selectedStatusId : options.statusId,
        selectedTagIds: options.tagIds ?? baseForm.selectedTagIds,
      },
      categoryInputValue: options.categoryLabel ?? "",
      autofocus: true,
      revealText: null,
      lastActivatedAt: activatedAt,
      editorSessionId: reusable.editorSessionId + 1,
    }
    const backStack =
      state.activeKey !== null && state.activeKey !== reusable.key
        ? boundBackStack(
            [...state.backStack.filter((item) => item !== reusable.key), state.activeKey],
            cap,
          )
        : state.backStack.filter((item) => item !== reusable.key)
    return {
      state: {
        ...state,
        activeKey: reusable.key,
        backStack,
        openItems: entriesAfterActivation(state.openItems, reusable.key, activatedAt).map((entry) =>
          entry.key === reusable.key ? reused : entry,
        ),
      },
      removed: [],
    }
  }

  const entry = createEntry(`draft:${state.nextDraftSequence}`, {
    form: {
      ...createDefaultTextCaptureForm(),
      selectedCategoryId: options.categoryId ?? null,
      selectedSubcategoryId: options.categoryId == null ? null : (options.subcategoryId ?? null),
      selectedStatusId: options.statusId ?? null,
      selectedTagIds: options.tagIds ?? [],
    },
    categoryInputValue: options.categoryLabel ?? "",
  })

  return insertActivateEvict(
    { ...state, nextDraftSequence: state.nextDraftSequence + 1 },
    entry,
    cap,
  )
}

/**
 * Walk backwards through visit history rather than toggling between the two
 * most recent entries. Popping without pushing is what keeps the walk
 * monotonic: A → B → C, back, back lands on A rather than returning to C.
 */
export const goBack = (state: OpenItemsState): OpenItemsState => {
  const backStack = [...state.backStack]

  while (backStack.length > 0) {
    const key = backStack.pop()
    if (key === undefined || key === state.activeKey) continue

    const entry = findEntry(state, key)
    if (!entry) continue

    const activatedAt = nextActivatedAt(state)
    return {
      ...state,
      openItems: entriesAfterActivation(state.openItems, key, activatedAt),
      activeKey: key,
      backStack,
    }
  }

  return backStack.length === state.backStack.length ? state : { ...state, backStack }
}

export const closeEntry = (
  state: OpenItemsState,
  key: OpenItemKey,
  cap: number = MAX_OPEN_ITEMS_DEFAULT,
): OpenItemsResult => {
  const entry = findEntry(state, key)
  if (!entry) return { state, removed: [] }

  const withoutEntry: OpenItemsState = {
    ...state,
    openItems: state.openItems.filter((item) => item.key !== key),
    backStack: state.backStack.filter((item) => item !== key),
  }

  if (state.activeKey !== key) {
    return { state: withoutEntry, removed: [entry] }
  }

  const orphaned: OpenItemsState = { ...withoutEntry, activeKey: null }
  const backTarget = getBackTarget(orphaned)
  const nextKey = backTarget?.key ?? orphaned.openItems[0]?.key ?? null

  if (nextKey === null) {
    const { state: withDraft } = openNewDraft(orphaned, {}, cap)
    return { state: withDraft, removed: [entry] }
  }

  const activatedAt = nextActivatedAt(orphaned)
  return {
    state: {
      ...orphaned,
      activeKey: nextKey,
      openItems: entriesAfterActivation(orphaned.openItems, nextKey, activatedAt),
      backStack: orphaned.backStack.filter((item) => item !== nextKey),
    },
    removed: [entry],
  }
}

export const patchEntry = (
  state: OpenItemsState,
  key: OpenItemKey,
  patch: Partial<OpenItemEntry> | ((entry: OpenItemEntry) => Partial<OpenItemEntry>),
): OpenItemsState => {
  const index = state.openItems.findIndex((entry) => entry.key === key)
  if (index === -1) return state

  const current = state.openItems[index]
  if (!current) return state

  const resolved = typeof patch === "function" ? patch(current) : patch
  const next = { ...current, ...resolved }

  const openItems = [...state.openItems]
  openItems[index] = next
  return { ...state, openItems }
}

export const patchEntryForm = (
  state: OpenItemsState,
  key: OpenItemKey,
  form: TextCaptureFormState | ((current: TextCaptureFormState) => TextCaptureFormState),
): OpenItemsState =>
  patchEntry(state, key, (entry) => ({
    form: typeof form === "function" ? form(entry.form) : form,
  }))

/**
 * Drop every entry pointing at a note that no longer exists. Used after a
 * delete so a closed note cannot linger in the recent list.
 */
export const closeEntriesForItem = (
  state: OpenItemsState,
  itemId: ItemRef,
  cap: number = MAX_OPEN_ITEMS_DEFAULT,
): OpenItemsResult => {
  const entry = findEntryByItemId(state, itemId)
  if (!entry) return { state, removed: [] }
  return closeEntry(state, entry.key, cap)
}
