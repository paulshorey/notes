"use client"

import { useCallback } from "react"
import { TextCaptureForm } from "@/components/items/TextCaptureForm"
import { itemHeadline } from "@/lib/strings"
import { selectActiveEntry, useItemsAppStore } from "@/stores/itemsAppStore"
import type { OpenItemEntry } from "@/stores/openItems"
import { useItemsWorkspace } from "@/workspace/ItemsWorkspaceProvider"
import { EMPTY_ITEM_FORM, EMPTY_PENDING_TAG_LABELS } from "@/workspace/shared"

interface ItemEditorProps {
  /**
   * Bind this editor to a specific open-ring entry (used by the stacked `note` view).
   * When omitted, binds to the active entry (used by dialogs such as the `task` view).
   */
  entry?: OpenItemEntry | null
  autoHeight?: boolean
  editorAutofocus?: boolean
  editorFocusNonce?: number
  allowSearchReveal?: boolean
  canClose?: boolean
  onClose?: () => void
  onCloseEntry?: () => void
}

/**
 * The item editor every view shares, bound to an entry of the open-item ring.
 * Whichever view shows it, it edits the same entry, so an item opened from two views is
 * one draft.
 */
export function ItemEditor({
  entry,
  autoHeight = false,
  editorAutofocus,
  editorFocusNonce = 0,
  allowSearchReveal = true,
  canClose = false,
  onClose,
  onCloseEntry,
}: ItemEditorProps) {
  const {
    activeEntry,
    activeView,
    categories,
    createCategoryPending,
    createStatusPending,
    createTagPending,
    handleAddItemInCategory,
    handleCancelEdit,
    handleCreateCategory,
    handleCreateStatus,
    handleCreateSubcategory,
    handleSelectFiling,
    handleSelectStatus,
    handleSelectSubcategory,
    handleTagValuesChange,
    pasteUrlAsMarkdown,
    setActiveForm,
    setFormForEntry,
    statuses,
    tags,
    user,
  } = useItemsWorkspace()

  const targetEntry = entry !== undefined ? entry : activeEntry
  const targetKey = targetEntry?.key ?? null
  const targetUid = targetEntry?.uid
  const activation = targetEntry?.lastActivatedAt
  const revealText =
    allowSearchReveal && targetKey === activeEntry?.key ? (targetEntry?.revealText ?? null) : null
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
  const form = targetEntry?.form ?? EMPTY_ITEM_FORM
  const closeLabel =
    onCloseEntry !== undefined ? `Close “${itemHeadline(form.description)}”` : undefined

  return (
    <TextCaptureForm
      prominent={activeView.editorProminent}
      onClose={onClose}
      autoHeight={autoHeight}
      saveStatus={targetEntry?.saveStatus ?? "idle"}
      canClose={canClose}
      closeLabel={closeLabel}
      form={form}
      setForm={targetKey !== null ? (value) => setFormForEntry(targetKey, value) : setActiveForm}
      editingItemId={targetEntry?.itemId ?? null}
      userPresent={Boolean(user)}
      pasteUrlAsMarkdown={pasteUrlAsMarkdown}
      categories={categories}
      statuses={statuses}
      tags={tags}
      pendingTagLabels={targetEntry?.pendingTagLabels ?? EMPTY_PENDING_TAG_LABELS}
      // The editor holds one document per entry, named by the entry's uid. A ring key
      // is not enough: each workspace has its own ring, and the first draft in each
      // has the same key, so the editor would keep showing the other workspace's text.
      entryIdentity={targetEntry?.uid ?? targetEntry?.key ?? "none"}
      descriptionEditorSessionId={`${targetEntry?.uid ?? targetEntry?.key ?? "none"}:${targetEntry?.editorSessionId ?? 0}`}
      editorAutofocus={editorAutofocus ?? targetEntry?.autofocus ?? false}
      editorFocusNonce={editorFocusNonce}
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
      onCancelEdit={onCloseEntry ?? handleCancelEdit}
      onAddItem={handleCancelEdit}
      onAddItemInCategory={() => handleAddItemInCategory(targetKey)}
    />
  )
}
