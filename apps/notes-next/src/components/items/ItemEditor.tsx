"use client"

import { memo, useCallback } from "react"
import { TextEditorControl } from "@/capabilities/text/TextEditorControl"
import { TextCaptureForm } from "@/components/items/TextCaptureForm"
import { itemHeadline } from "@/lib/strings"
import { selectActiveEntry, useItemsAppStore } from "@/stores/itemsAppStore"
import { isEmptyDraft, type OpenItemEntry } from "@/stores/openItems"
import { useItemsWorkspace } from "@/workspace/ItemsWorkspaceProvider"
import { EMPTY_PENDING_TAG_LABELS } from "@/workspace/shared"

interface EntryTextProps {
  entry: OpenItemEntry
  active: boolean
  noteMode: boolean
  autofocus: boolean
  revealText: string | null
  onRevealApplied?: () => void
}

// Only the text surface stays mounted. Pickers and other form state belong to the active item.
const EntryText = memo(function EntryText({
  entry,
  active,
  noteMode,
  autofocus,
  revealText,
  onRevealApplied,
}: EntryTextProps) {
  const patchForm = useItemsAppStore((state) => state.patchEntryForm)
  return (
    <div inert={!active}>
      <TextEditorControl
        draft={entry.form}
        onChange={(patch) => patchForm(entry.key, (form) => ({ ...form, ...patch(form) }))}
        documentId={`${entry.uid}:${entry.editorSessionId}`}
        noteMode={noteMode}
        autofocus={autofocus}
        focusNonce={noteMode ? entry.lastActivatedAt : undefined}
        revealText={revealText}
        onRevealApplied={onRevealApplied}
        placeholder="Write now, organize later..."
      />
    </div>
  )
})

interface ItemEditorProps {
  allowSearchReveal?: boolean
  onClose?: () => void
}

/**
 * The item editor every view shares, bound to an entry of the open-item ring.
 * Whichever view shows it, it edits the same entry, so an item opened from two views is
 * one draft.
 */
export function ItemEditor({ allowSearchReveal = true, onClose }: ItemEditorProps) {
  const {
    activeEntry,
    activeForm,
    activeView,
    categories,
    createCategoryPending,
    createStatusPending,
    createTagPending,
    handleAddItemInCategory,
    handleAddItem,
    handleCloseOpenItem,
    handleCreateCategory,
    handleCreateStatus,
    handleCreateSubcategory,
    handleSelectFiling,
    handleSelectStatus,
    handleSelectSubcategory,
    handleTagValuesChange,
    openItems,
    setFormForEntry,
    statuses,
    tags,
    user,
  } = useItemsWorkspace()

  const noteMode = activeView.kind === "note"
  const targetKey = activeEntry?.key ?? null
  const targetUid = activeEntry?.uid
  const activation = activeEntry?.lastActivatedAt
  const explicitlyOpened = useItemsAppStore(
    (state) =>
      state.lastOpenRequest?.uid === targetUid && state.lastOpenRequest?.activatedAt === activation,
  )
  const revealText = allowSearchReveal ? (activeEntry?.revealText ?? null) : null
  const acknowledgeReveal = useCallback(() => {
    if (targetKey === null || revealText === null) return
    const state = useItemsAppStore.getState()
    const current = selectActiveEntry(state)
    if (
      current?.key === targetKey &&
      current.uid === targetUid &&
      current.lastActivatedAt === activation &&
      current.revealText === revealText
    ) {
      state.patchEntry(targetKey, { revealText: null })
    }
  }, [activation, revealText, targetKey, targetUid])
  const editors = noteMode ? openItems : activeEntry ? [activeEntry] : []
  const closeNote = noteMode && activeEntry ? () => handleCloseOpenItem(activeEntry.key) : undefined
  const canClose = Boolean(
    onClose || (activeEntry && (openItems.length > 1 || !isEmptyDraft(activeEntry))),
  )

  return (
    <TextCaptureForm
      entryUid={targetUid ?? "none"}
      prominent={activeView.editorProminent}
      onClose={onClose ?? closeNote}
      noteMode={noteMode}
      saveStatus={activeEntry?.saveStatus ?? "idle"}
      canClose={canClose}
      closeLabel={closeNote ? `Close “${itemHeadline(activeForm.description)}”` : undefined}
      form={activeForm}
      setForm={(value) => {
        if (targetKey !== null) setFormForEntry(targetKey, value)
      }}
      editingItemId={activeEntry?.itemId ?? null}
      userPresent={Boolean(user)}
      categories={categories}
      statuses={statuses}
      tags={tags}
      pendingTagLabels={activeEntry?.pendingTagLabels ?? EMPTY_PENDING_TAG_LABELS}
      createCategoryPending={createCategoryPending}
      createStatusPending={createStatusPending}
      createTagPending={createTagPending}
      onSelectFiling={(filing) => handleSelectFiling(filing, targetKey)}
      onSelectSubcategoryId={(rawId) => handleSelectSubcategory(rawId, targetKey)}
      onCreateSubcategory={(label) => handleCreateSubcategory(label, targetKey)}
      onSelectStatusId={(rawId) => handleSelectStatus(rawId, targetKey)}
      onCreateCategory={(label) => handleCreateCategory(label, targetKey)}
      onCreateStatus={(label) => handleCreateStatus(label, targetKey)}
      onTagValuesChange={(values) => handleTagValuesChange(values, targetKey)}
      onAddItem={handleAddItem}
      onAddItemInCategory={handleAddItemInCategory}
    >
      {editors.map((entry) => {
        const active = entry.key === targetKey
        return (
          <EntryText
            key={entry.uid}
            entry={entry}
            active={active}
            noteMode={noteMode}
            autofocus={active && entry.autofocus && (!noteMode || explicitlyOpened)}
            revealText={active ? revealText : null}
            onRevealApplied={active ? acknowledgeReveal : undefined}
          />
        )
      })}
    </TextCaptureForm>
  )
}
