import type { ItemSaveStatus } from "@/types/items"

export const STORAGE_KEY = "notes-app-user-id"
export const STATUS_MESSAGE_TTL_MS = 4000
// Keep this boundary aligned with the navigation CSS modules.
export const SIDEBAR_OVERLAY_MEDIA_QUERY = "(max-width: 720px)"

export const SAVE_STATUS_LABELS: Record<ItemSaveStatus, string> = {
  idle: "Ready to save",
  unsaved: "Unsaved changes",
  saving: "Saving…",
  saved: "All changes saved",
  error: "Could not save — retrying",
}
