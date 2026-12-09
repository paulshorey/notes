import type { ItemSaveStatus } from "@/types/items"

export const STORAGE_KEY = "notes-app-user-id"
export const STATUS_MESSAGE_TTL_MS = 4000
// Keep these breakpoints aligned with the navigation CSS modules.
export const SIDEBAR_OVERLAY_MEDIA_QUERY = "(max-width: 1024px)"
export const SIDEBAR_PHONE_MEDIA_QUERY = "(max-width: 600px)"

export const SAVE_STATUS_LABELS: Record<ItemSaveStatus, string> = {
  idle: "Ready to save",
  unsaved: "Unsaved changes",
  saving: "Saving…",
  saved: "All changes saved",
  error: "Could not save — retrying",
}
