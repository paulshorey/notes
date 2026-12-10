"use client"

import type { ItemRecord } from "@lib/db-items"
import { differingItemFields, editedItemFields, storedItemFields } from "@/lib/itemDraft"
import type { OpenItemEntry } from "@/stores/openItems"
import { draftHoldsContent } from "@/capabilities/draftParts"
import { Notification } from "@mantine/core"
import { useState } from "react"
import styles from "./FeedbackNotifications.module.css"

interface FeedbackNotificationsProps {
  entry: Pick<OpenItemEntry, "uid" | "form" | "conflict"> | null
  onAcceptStoredItem: (item: ItemRecord) => void
  onKeepConflictingEdits: (item: ItemRecord) => void
  statusMessage: string | null
  errorMessage: string | null
  searchErrorMessage: string | null
  onDismissStatus: () => void
  onDismissError: () => void
  onDismissSearchError: () => void
}

function formatSavedField(field: string, item: ItemRecord) {
  const labels: Record<string, string> = {
    description: "Text",
    categoryId: "Category",
    subcategoryId: "Subcategory",
    statusId: "Status",
    tagIds: "Tags",
    timeDue: "Due",
    timeRemind: "Reminder",
    timeStart: "Start",
    timeEnd: "End",
    entryDate: "Journal day",
  }
  const values = {
    ...storedItemFields(item),
    categoryId: item.category?.label,
    subcategoryId: item.subcategory?.label,
    statusId: item.status?.label,
    tagIds: item.tags.map((tag) => tag.label).join(", "),
  }
  return `${labels[field] ?? field}: ${(values as Record<string, unknown>)[field] || "(none)"}`
}

export function FeedbackNotifications({
  entry,
  onAcceptStoredItem,
  onKeepConflictingEdits,
  statusMessage,
  errorMessage,
  searchErrorMessage,
  onDismissStatus,
  onDismissError,
  onDismissSearchError,
}: FeedbackNotificationsProps) {
  const [showsSavedText, setShowsSavedText] = useState(false)

  const saveConflictItem = entry?.conflict
  const fields =
    entry && saveConflictItem
      ? differingItemFields(
          {
            timeStart: null,
            timeEnd: null,
            entryDate: null,
            ...editedItemFields(entry.form, null),
          },
          saveConflictItem,
        )
      : []
  const deleting = entry && !draftHoldsContent(entry.form)
  if (!saveConflictItem && !statusMessage && !errorMessage && !searchErrorMessage) {
    return null
  }

  return (
    <div className={styles.feedback}>
      {saveConflictItem && (
        <Notification
          className={styles.feedbackNotification}
          color="orange"
          title={`Changes to ${saveConflictItem.description?.split("\n")[0]?.slice(0, 60) || "Untitled item"}`}
          withCloseButton={false}
        >
          Automatic saving is paused for this item.{" "}
          <button
            type="button"
            className={styles.feedbackAction}
            onClick={() => setShowsSavedText((shown) => !shown)}
          >
            {showsSavedText ? "Hide the saved version" : "Show the saved version"}
          </button>{" "}
          to compare your edits, or{" "}
          <button
            type="button"
            className={styles.feedbackAction}
            onClick={() => onKeepConflictingEdits(saveConflictItem)}
          >
            {deleting ? "delete this saved item" : "save your edits"}
          </button>
          .{" "}
          <button
            type="button"
            className={styles.feedbackAction}
            onClick={() => onAcceptStoredItem(saveConflictItem)}
          >
            Use the saved version
          </button>
          {showsSavedText && (
            <pre className={styles.savedText}>
              {(fields.length ? fields : ["description"])
                .map((field) => formatSavedField(field, saveConflictItem))
                .join("\n")}
            </pre>
          )}
        </Notification>
      )}
      {statusMessage && (
        <Notification
          className={styles.feedbackNotification}
          color="teal"
          radius="md"
          title="Done"
          withCloseButton
          onClose={onDismissStatus}
        >
          {statusMessage}
        </Notification>
      )}
      {errorMessage && (
        <Notification
          className={styles.feedbackNotification}
          color="red"
          radius="md"
          title="Something went wrong"
          withCloseButton
          onClose={onDismissError}
        >
          {errorMessage}
        </Notification>
      )}
      {searchErrorMessage && (
        <Notification
          className={styles.feedbackNotification}
          color="red"
          radius="md"
          title="Search unavailable"
          withCloseButton
          onClose={onDismissSearchError}
        >
          {searchErrorMessage}
        </Notification>
      )}
    </div>
  )
}
