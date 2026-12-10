import { newPublicUid } from "@/lib/publicUid"

// sessionStorage survives a reload, while independently opened tabs have separate journals.
// Identical retries reuse an ID. Changed requests get their own ID.
type Attempts = { ids: string[]; request: string; fields: string[] }

export function createSaveAttempts(storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">) {
  const entries = new Map<string, Attempts>()
  function read(key: string): Attempts | undefined {
    const cached = entries.get(key)
    if (cached) return cached
    try {
      const value = JSON.parse((storage ?? sessionStorage).getItem(key) ?? "null")
      if (
        value &&
        Array.isArray(value.ids) &&
        typeof value.request === "string" &&
        Array.isArray(value.fields)
      )
        return value
    } catch {
      // A tab without available storage can still recognize its in-memory attempts.
    }
  }
  return {
    begin(key: string, method: string, body: { item?: object }) {
      const previous = read(key)
      const request = JSON.stringify([method, body])
      if (previous?.request === request && previous.ids.length) return previous.ids.at(-1)!
      const id = newPublicUid()
      const fields = [
        ...new Set([
          ...(previous?.fields ?? []),
          ...Object.keys(body.item ?? {}).filter(
            (field) => field !== "workspaceId" && field !== "uid",
          ),
        ]),
      ]
      const value = { fields, ids: [...(previous?.ids ?? []).slice(-7), id], request }
      entries.set(key, value)
      try {
        const tab = storage ?? sessionStorage
        tab.setItem(key, JSON.stringify(value))
      } catch {
        // After a reload without this evidence, reconciliation requires the user's decision.
      }
      return id
    },
    hasCreate(key: string) {
      return read(key)?.request.startsWith('["POST",') ?? false
    },
    fields(key: string) {
      return read(key)?.fields ?? []
    },
    owns(key: string, id: string | null) {
      return Boolean(id && read(key)?.ids.includes(id))
    },
    clear(key: string) {
      entries.delete(key)
      try {
        const tab = storage ?? sessionStorage
        tab.removeItem(key)
      } catch {
        // Obsolete IDs can only identify the revisions that actually carried them.
      }
    },
  }
}
