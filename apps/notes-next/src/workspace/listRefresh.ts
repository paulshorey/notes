import { fetchWithTimeout, readJson } from "@/lib/api"
import { type WorkspaceLists as Lists, updateItemsCacheList } from "@/lib/itemsCache"
import {
  mergeStartupCategories,
  mergeStartupItems,
  mergeStartupStatuses,
  mergeStartupTags,
} from "@/lib/startupItems"
import { useWorkspaceStore } from "@/stores/workspaceStore"

const taxonomy = ["categories", "tags", "statuses"] as const
type Field = keyof Lists

const merge: {
  [K in Field]: (before: Lists[K], live: Lists[K], fresh: Lists[K]) => Lists[K]
} = {
  items: mergeStartupItems,
  categories: mergeStartupCategories,
  tags: mergeStartupTags,
  statuses: mergeStartupStatuses,
}

/** List reads can overlap each other and saves. Only the latest read of each
 * list may commit, and it must reconcile writes completed while it was out. */
export function createListRefresh(setLoading: (loading: boolean) => void) {
  type Failure = { field: Field; error: unknown }
  type Read = { done?: Promise<Failure[]> }
  const latest = new Map<Field | "all", Read>()
  const { getState, subscribe, setState } = useWorkspaceStore
  let disposed = false
  let loading = false
  const showColdLoad = (next: boolean) => {
    if (loading !== next) setLoading(next)
    loading = next
  }

  // A trip away and back must also invalidate reads started before the switch.
  const watchWorkspace = () => {
    disposed = false
    const stop = subscribe((next, prev) => {
      if (next.activeWorkspaceId !== prev.activeWorkspaceId || next.user?.id !== prev.user?.id) {
        latest.clear()
        showColdLoad(false)
      }
    })
    return () => {
      disposed = true
      stop()
      latest.clear()
      showColdLoad(false)
    }
  }

  async function refresh(
    userId: number,
    workspaceId: number | null,
    fields: readonly Field[],
    onReady?: (lists: Lists) => void,
  ) {
    const before = getState()
    if (
      disposed ||
      workspaceId === null ||
      workspaceId !== before.activeWorkspaceId ||
      userId !== before.user?.id
    )
      return false

    const request: Read = {}
    if (onReady) latest.set("all", request)
    const current = (field: Field | "all") => latest.get(field) === request
    const load = async <K extends Field>(field: K): Promise<Failure | undefined> => {
      latest.set(field, request)
      if (field === "items") showColdLoad(before.items.length === 0)
      try {
        const data = await fetchWithTimeout(
          `/api/${field}?workspaceId=${workspaceId}`,
          readJson<Pick<Lists, K>>,
          { cache: "no-store" },
        )
        if (!current(field)) return
        const live = getState()[field]
        // Keep server recency order for untouched picker lists. Items must also
        // check revision numbers and confirmed deletions on unchanged lists.
        const value =
          field !== "items" && live === before[field]
            ? data[field]
            : merge[field](before[field], live, data[field])
        setState({ [field]: value })
        updateItemsCacheList(userId, workspaceId, field, value)
      } catch (error) {
        return { field, error }
      } finally {
        if (field === "items" && current(field)) showColdLoad(false)
      }
    }
    request.done = Promise.all(fields.map(load)).then((outcomes) =>
      outcomes.filter((outcome) => outcome !== undefined),
    )
    if (!onReady) {
      const failures = await request.done
      const failure = failures.find(({ field }) => current(field))
      if (failure) throw failure.error
      return fields.every(current)
    }

    // Only the newest full refresh remaps editors. If another read took over
    // just the items or vocabulary, wait for it and use the live lists together.
    // A failure matters only if its read still owns that field.
    while (current("all")) {
      const reads = fields.map((field) => latest.get(field))
      const failures = await Promise.all(reads.map((read) => read?.done))
      if (!current("all")) return false
      if (fields.every((field, index) => latest.get(field) === reads[index])) {
        for (const [index, field] of fields.entries()) {
          const failure = failures[index]?.find((failed) => field === failed.field)
          if (failure) throw failure.error
        }
        onReady(getState())
        return true
      }
    }
    return false
  }

  return {
    watchWorkspace,
    loadItems: (userId: number, workspaceId = getState().activeWorkspaceId) =>
      refresh(userId, workspaceId, ["items"]),
    loadTaxonomy: (userId: number, workspaceId: number) => refresh(userId, workspaceId, taxonomy),
    loadLists: (userId: number, workspaceId: number, onReady: (lists: Lists) => void) =>
      refresh(userId, workspaceId, ["items", ...taxonomy], onReady),
  }
}
