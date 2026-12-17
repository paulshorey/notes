import type { RefObject } from "react"
import { create } from "zustand"
import type { ItemRecord } from "@lib/db-items"
import type { ItemGroupTarget, MoveToWorkspaceAction } from "@lib/db-items/contracts/item-group-actions"
import type { ItemKindKey } from "@lib/db-items/contracts/item-kinds"
import type { TextCaptureFormState, ItemSaveStatus } from "@/types/items"
import { DEFAULT_VIEW_KIND } from "@/views/registry"
import {
  activate as activateEntryIn,
  claimActiveEntry,
  clampMaxOpenItems,
  closeEntriesForItem as closeEntriesForItemIn,
  closeEntry as closeEntryIn,
  createEmptyOpenItemsState,
  evictToCap,
  getActiveEntry,
  openExistingItem as openExistingItemIn,
  openNewDraft as openNewDraftIn,
  patchEntry as patchEntryIn,
  patchEntryForm,
  MAX_OPEN_ITEMS_DEFAULT,
  type ItemRef,
  type OpenItemEntry,
  type OpenItemKey,
  type OpenItemsState,
} from "./openItems"

type State = OpenItemsState & {
  itemGroupDialog:
    | { target: ItemGroupTarget; intent: "rename" | "delete" | "move"; label: string }
    | {
        target: ItemGroupTarget
        intent: "move-to-workspace"
        anchorRef: RefObject<HTMLElement | null>
      }
    | {
        target: { kind: "item"; itemId: number }
        intent: "move-to-workspace"
        sourceWorkspaceId: number
        action: MoveToWorkspaceAction
      }
    | null
  backupOperation: "download" | "restore" | null
  /**
   * Whether the navigation drawer is open on mobile/tablet. Desktop keeps
   * the resizable results column visible.
   */
  resultsListVisible: boolean
  /**
   * Tag filter currently selected in the notes results footer.
   * Null means all tags are visible.
   */
  selectedTagId: number | null
  /**
   * Query used by the app header search field.
   */
  searchQuery: string
  /**
   * How many notes stay open at once. Mirrors the `notesApp.maxOpenNotes`
   * user preference; kept here so the ring actions do not need it threaded
   * through every call site.
   */
  maxOpenItems: number
  /**
   * The view on screen and whether it always shows the editor. An entry the user
   * opens is handed to this view; see `claimActiveEntry`.
   */
  activeViewKind: ItemKindKey
  activeViewAlwaysShowsEditor: boolean
  /**
   * Called with the active entry just before another view takes it over. The save
   * engine answers with what to do about edits made under the outgoing view.
   */
  beforeViewClaim: ((entry: OpenItemEntry) => ViewClaimPlan) | null
  /**
   * Counts the times the user opened or activated an entry. A view that shows its
   * editor on demand watches it, because opening the entry that is already active
   * changes nothing else.
   */
  openRequestCount: number
  /** The pending autofocus request for an explicit open. */
  pendingEditorFocus: { uid: string; activatedAt: number; view: ItemKindKey } | null
  /**
   * A hand-over waiting for the entry's pending edits to be saved under its outgoing
   * view. It completes after any successful save of that entry.
   */
  pendingViewClaim: { key: OpenItemKey; view: ItemKindKey } | null
}

/** How an entry's pending edits are settled before another view takes it over. */
export interface ViewClaimPlan {
  /**
   * A save of the edits under the outgoing view's rule. The entry changes view only
   * once it succeeds, so a failed save is still retried under the rule it was made by.
   */
  wait?: Promise<boolean>
}

type Actions = {
  setItemGroupDialog: (dialog: State["itemGroupDialog"]) => void
  openWorkspaceMovePicker: (
    target: ItemGroupTarget,
    anchorRef: RefObject<HTMLElement | null>,
  ) => void
  setBackupOperation: (operation: "download" | "restore" | null) => void
  resetDefaultState: () => void
  setBeforeViewClaim: (handler: State["beforeViewClaim"]) => void
  /**
   * Complete the hand-over waiting on this entry, if the entry is still wanted in that
   * view. Called after each successful save of the entry.
   */
  finishViewClaim: (key: OpenItemKey) => void
  /** Set the view on screen. A view that always shows the editor takes the active entry. */
  setActiveView: (kind: ItemKindKey, alwaysShowsEditor: boolean) => void
  setResultsListVisible: (visible: boolean | ((current: boolean) => boolean)) => void
  setSelectedTagId: (tagId: number | null) => void
  setSearchQuery: (query: string) => void
  /** Lowering the cap evicts immediately; the dropped entries are returned. */
  setMaxOpenItems: (value: number) => OpenItemEntry[]
  openExistingItem: (item: ItemRecord) => OpenItemEntry[]
  openNewDraft: (options?: {
    categoryId?: number | null
    subcategoryId?: number | null
    statusId?: number | null
    tagIds?: number[]
    categoryLabel?: string
  }) => OpenItemEntry[]
  activateEntry: (key: OpenItemKey) => void
  takeEditorFocusRequest: (uid: string, activatedAt: number, view: ItemKindKey) => boolean
  closeEntry: (key: OpenItemKey) => OpenItemEntry[]
  closeEntriesForItem: (itemId: ItemRef) => OpenItemEntry[]
  patchEntry: (
    key: OpenItemKey,
    patch: Partial<OpenItemEntry> | ((entry: OpenItemEntry) => Partial<OpenItemEntry>),
  ) => void
  patchEntryForm: (
    key: OpenItemKey,
    form: TextCaptureFormState | ((current: TextCaptureFormState) => TextCaptureFormState),
  ) => void
  patchEveryEntry: (patch: (entry: OpenItemEntry) => Partial<OpenItemEntry>) => void
  replaceOpenItems: (next: OpenItemsState) => void
}

export type ItemsAppStore = State & Actions

const defaultState: State = {
  itemGroupDialog: null,
  backupOperation: null,
  ...createEmptyOpenItemsState(),
  resultsListVisible: true,
  selectedTagId: null,
  searchQuery: "",
  maxOpenItems: MAX_OPEN_ITEMS_DEFAULT,
  activeViewKind: DEFAULT_VIEW_KIND,
  activeViewAlwaysShowsEditor: true,
  beforeViewClaim: null,
  openRequestCount: 0,
  pendingEditorFocus: null,
  pendingViewClaim: null,
}

const openItemsSlice = (state: State): OpenItemsState => ({
  openItems: state.openItems,
  activeKey: state.activeKey,
  backStack: state.backStack,
  nextDraftSequence: state.nextDraftSequence,
})

export const useItemsAppStore = create<ItemsAppStore>((set, get) => {
  /**
   * Commit a new ring first, then hand its active entry to the view on screen.
   * Committing before calling `beforeViewClaim` ensures synchronous patches made
   * by the save engine (`saveStatus: "saving"`, `needsReconcile: true`) are never
   * overwritten by a stale pre-hook snapshot of the ring.
   */
  const commitRingWithClaim = (ring: OpenItemsState, { opened = false } = {}) => {
    const requested = opened ? getActiveEntry(ring) : null
    set({
      ...ring,
      ...(opened
        ? {
            openRequestCount: get().openRequestCount + 1,
            pendingEditorFocus: requested
              ? {
                  uid: requested.uid,
                  activatedAt: requested.lastActivatedAt,
                  view: get().activeViewKind,
                }
              : null,
          }
        : {}),
    })
    const current = get()
    // Nothing is decided here, so a hand-over already waiting keeps waiting.
    if (!opened && !current.activeViewAlwaysShowsEditor) return
    const active = getActiveEntry(openItemsSlice(current))
    const view = current.activeViewKind
    if (!active || active.view === view) {
      set({ pendingViewClaim: null })
      return
    }
    const plan = current.beforeViewClaim?.(active) ?? {}
    if (plan.wait) {
      const { key } = active
      set({ pendingViewClaim: { key, view } })
      void plan.wait.then((saved) => {
        if (saved) useItemsAppStore.getState().finishViewClaim(key)
      })
      return
    }
    set({
      ...claimActiveEntry(openItemsSlice(get()), view),
      pendingViewClaim: null,
    })
  }

  return {
  ...defaultState,
  setItemGroupDialog: (itemGroupDialog) => set({ itemGroupDialog }),
  openWorkspaceMovePicker: (target, anchorRef) =>
    set({ itemGroupDialog: { target, anchorRef, intent: "move-to-workspace" } }),
  setBackupOperation: (backupOperation) => set({ backupOperation }),
  // The view on screen and the engine's hook outlive a session reset.
  resetDefaultState: () => {
    set((current) => ({
      ...defaultState,
      ...createEmptyOpenItemsState(),
      activeViewKind: current.activeViewKind,
      activeViewAlwaysShowsEditor: current.activeViewAlwaysShowsEditor,
      beforeViewClaim: current.beforeViewClaim,
      openRequestCount: current.openRequestCount,
      pendingViewClaim: null,
    }))
  },
  finishViewClaim: (key) => {
    const current = get()
    const pending = current.pendingViewClaim
    if (pending?.key !== key) return
    const wanted = current.activeKey === key && current.activeViewKind === pending.view
    set({
      ...(wanted ? claimActiveEntry(openItemsSlice(current), pending.view) : {}),
      pendingViewClaim: null,
    })
  },
  setBeforeViewClaim: (beforeViewClaim) => set({ beforeViewClaim }),
  setActiveView: (kind, alwaysShowsEditor) => {
    set((current) => ({
      activeViewKind: kind,
      activeViewAlwaysShowsEditor: alwaysShowsEditor,
      pendingEditorFocus: current.activeViewKind === kind ? current.pendingEditorFocus : null,
    }))
    if (alwaysShowsEditor) commitRingWithClaim(openItemsSlice(get()))
  },
  setResultsListVisible: (visible) => {
    set((current) => ({
      resultsListVisible:
        typeof visible === "function" ? visible(current.resultsListVisible) : visible,
    }))
  },
  setSelectedTagId: (tagId) => {
    set({ selectedTagId: tagId })
  },
  setSearchQuery: (query) => {
    set({ searchQuery: query })
  },
  setMaxOpenItems: (value) => {
    const maxOpenItems = clampMaxOpenItems(value)
    const { state, removed } = evictToCap(openItemsSlice(get()), maxOpenItems)
    set({ ...state, maxOpenItems })
    return removed
  },
  // Opening or activating an entry is the user choosing to work on it here, so the
  // view on screen takes it over. An entry that becomes active some other way (its
  // neighbor closed, the ring was restored) is taken over only by a view that then
  // shows it in its editor.
  openExistingItem: (item) => {
    const { state, removed } = openExistingItemIn(
      openItemsSlice(get()),
      item,
      get().maxOpenItems,
    )
    commitRingWithClaim(state, { opened: true })
    return removed
  },
  openNewDraft: (options = {}) => {
    const { state, removed } = openNewDraftIn(openItemsSlice(get()), options, get().maxOpenItems)
    commitRingWithClaim(state, { opened: true })
    return removed
  },
  activateEntry: (key) => {
    const state = activateEntryIn(openItemsSlice(get()), key, get().maxOpenItems)
    commitRingWithClaim(state, { opened: true })
  },
  takeEditorFocusRequest: (uid, activatedAt, view) => {
    const request = get().pendingEditorFocus
    if (request?.uid !== uid || request.activatedAt !== activatedAt || request.view !== view) {
      return false
    }
    set({ pendingEditorFocus: null })
    return true
  },
  closeEntry: (key) => {
    const prevOpenCount = get().openItems.length
    const { state, removed } = closeEntryIn(openItemsSlice(get()), key, get().maxOpenItems)
    const replacedLastWithDraft =
      get().activeViewAlwaysShowsEditor &&
      removed.length > 0 &&
      prevOpenCount === 1 &&
      state.openItems.length === 1 &&
      state.activeKey !== key
    commitRingWithClaim(state, { opened: replacedLastWithDraft })
    return removed
  },
  closeEntriesForItem: (itemId) => {
    const { state, removed } = closeEntriesForItemIn(
      openItemsSlice(get()),
      itemId,
      get().maxOpenItems,
    )
    commitRingWithClaim(state)
    return removed
  },
  patchEntry: (key, patch) => {
    set(patchEntryIn(openItemsSlice(get()), key, patch))
  },
  patchEntryForm: (key, form) => {
    set(patchEntryForm(openItemsSlice(get()), key, form))
  },
  patchEveryEntry: (patch) => {
    set((current) => ({
      openItems: current.openItems.map((entry) => ({ ...entry, ...patch(entry) })),
    }))
  },
  replaceOpenItems: (next) => {
    commitRingWithClaim(next)
  },
  }
})

// Every selector below returns an existing reference or a primitive. A
// selector that builds a new object or array each call hands
// useSyncExternalStore a fresh snapshot on every render and loops forever —
// derive that kind of value with useMemo in the component instead.

export const selectActiveEntry = (state: ItemsAppStore): OpenItemEntry | null =>
  getActiveEntry(state)

export const selectActiveSaveStatus = (state: ItemsAppStore): ItemSaveStatus =>
  getActiveEntry(state)?.saveStatus ?? "idle"

/**
 * True when a note the user is not looking at is mid-save or failed to save,
 * so the recent button can badge. A background entry sitting at `unsaved` is
 * normal and transient, so it does not count.
 */
export const selectHasBackgroundSaveActivity = (state: ItemsAppStore): boolean =>
  state.openItems.some(
    (entry) =>
      entry.key !== state.activeKey &&
      (entry.saveStatus === "saving" || entry.saveStatus === "error"),
  )
