"use client"

import { useCallback } from "react"
import { TextCaptureForm } from "@/components/items/TextCaptureForm"
import { itemHeadline } from "@/lib/strings"
import { selectActiveEntry, useItemsAppStore } from "@/stores/itemsAppStore"
import { isEmptyDraft } from "@/stores/openItems"
import { useItemsWorkspace } from "@/workspace/ItemsWorkspaceProvider"
import { EMPTY_PENDING_TAG_LABELS } from "@/workspace/shared"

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
      state.lastOpenRequest?.uid === targetUid &&
      state.lastOpenRequest?.activatedAt === activation,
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
  const identity = targetUid ?? targetKey ?? "none"
  const closeNote = noteMode && activeEntry ? () => handleCloseOpenItem(activeEntry.key) : undefined
  const canClose = Boolean(
    onClose || (activeEntry && (openItems.length > 1 || !isEmptyDraft(activeEntry))),
  )

  return (
    <TextCaptureForm
      key={identity}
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
      descriptionEditorSessionId={`${identity}:${activeEntry?.editorSessionId ?? 0}`}
      editorAutofocus={Boolean(activeEntry?.autofocus && (!noteMode || explicitlyOpened))}
      editorFocusNonce={noteMode ? activation : undefined}
      editorRevealText={revealText}
      onEditorRevealApplied={acknowledgeReveal}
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
    />
  )
}
