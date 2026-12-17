"use client"

import { Button, Popup, Spin } from "@gravity-ui/uikit"
import { VisuallyHidden } from "@mantine/core"
import { FilterablePicker } from "@/components/ui/FilterablePicker"
import {
  Check,
  DotsThree,
  FolderOpen,
  FolderSimple,
  Plus,
  Tag,
  WarningCircle,
  X,
} from "@phosphor-icons/react"
import { type Dispatch, type ReactNode, type SetStateAction, useRef, useState } from "react"
import { useItemPickers, type ItemPickerProps } from "./useItemPickers"
import { ItemOptionsPanel } from "./ItemOptionsPanel"
import type { StatusRecord } from "@lib/db-items"
import type { ItemSaveStatus, TextCaptureFormState } from "@/types/items"
import { ScheduleField, isScheduleFieldExpanded } from "@/capabilities/schedule/ScheduleField"
import type { EditorPart } from "@/views/registry"
import { StatusPicker } from "@/capabilities/status/StatusPicker"
import { SAVE_STATUS_LABELS } from "@/constants/items"
import styles from "./TextCaptureForm.module.css"

interface ToolbarProps extends ItemPickerProps {
  setForm: Dispatch<SetStateAction<TextCaptureFormState>>
  editingItemId: number | null
  statuses: StatusRecord[]
  createStatusPending: boolean
  onSelectStatusId: (rawId: string) => void
  onCreateStatus: (label: string) => void | Promise<void>
  onAddItem: () => void
  onAddItemInCategory: () => void
  /**
   * The parts the view prioritizes in the toolbar. Defaults to what a note is about.
   */
  prominent?: readonly EditorPart[]
}

interface TextCaptureFormProps extends ToolbarProps {
  children: ReactNode
  entryUid: string
  noteMode: boolean
  saveStatus?: ItemSaveStatus
  canClose?: boolean
  closeLabel?: string
  onClose?: () => void
}

const NOTE_PARTS: readonly EditorPart[] = ["filing", "tags"]

function SaveStatusIndicator({ status }: { status: ItemSaveStatus }) {
  const label = status === "idle" || status === "unsaved" ? "" : SAVE_STATUS_LABELS[status]

  return (
    <div className={styles.saveIndicator} data-status={label ? status : undefined} role="status">
      <VisuallyHidden>{label}</VisuallyHidden>
      {status === "saving" && <Spin size="xs" aria-hidden />}
      {status === "saved" && <Check size={16} weight="bold" aria-hidden />}
      {status === "error" && <WarningCircle size={16} weight="bold" aria-hidden />}
    </div>
  )
}

export function TextCaptureForm({
  children,
  entryUid,
  noteMode,
  saveStatus = "idle",
  canClose = false,
  closeLabel,
  onClose,
  ...toolbar
}: TextCaptureFormProps) {
  const { form, pendingTagLabels } = toolbar
  const newItemHasUserInput =
    form.description !== "" ||
    form.selectedCategoryId !== null ||
    form.selectedStatusId !== null ||
    form.selectedTagIds.length > 0 ||
    pendingTagLabels.length > 0 ||
    form.dueExpanded ||
    form.timeDue !== null ||
    form.remindExpanded ||
    form.timeRemind !== null

  return (
    <section className={styles.formColumn}>
      {/* Notes save in the background, so there is no submit action. Enter in a
          date field would otherwise implicitly submit and reload the page. */}
      <form
        className={`${styles.form} ${noteMode ? styles.noteForm : ""}`}
        onSubmit={(event) => event.preventDefault()}
      >
        <div className={styles.formActions}>
          <SaveStatusIndicator status={saveStatus} />
          {onClose && (canClose || newItemHasUserInput) && (
            <Button
              view="flat"
              size="s"
              pin="round-round"
              type="button"
              onClick={onClose}
              aria-label={closeLabel ?? "Close"}
              className={styles.formSideButton}
            >
              <X size={14} weight="regular" />
            </Button>
          )}
        </div>

        <div className={styles.editors}>{children}</div>
        <TextCaptureToolbar key={entryUid} noteMode={noteMode} {...toolbar} />
      </form>
    </section>
  )
}

// Keep the final blank line beside the controls even when the toolbar wraps.
function measureNoteToolbar(toolbar: HTMLDivElement) {
  // Hidden editors keep their own bottom padding and scroll position.
  const editor = toolbar
    .closest("form")
    ?.querySelector<HTMLElement>(`.${styles.editors} > :not([inert])`)
  if (!editor) return
  let frame = 0
  const observer = new ResizeObserver(([entry]) => {
    cancelAnimationFrame(frame)
    const height = entry?.borderBoxSize[0]?.blockSize
    if (!height) return
    // Let resize notifications finish before changing the editor's layout.
    frame = requestAnimationFrame(() => {
      editor.style.setProperty("--notes-toolbar-height", `${height}px`)
    })
  })
  observer.observe(toolbar, { box: "border-box" })
  return () => {
    observer.disconnect()
    cancelAnimationFrame(frame)
  }
}

function TextCaptureToolbar({
  noteMode,
  form,
  setForm,
  editingItemId,
  userPresent,
  categories,
  statuses,
  tags,
  pendingTagLabels,
  createCategoryPending,
  createStatusPending,
  createTagPending,
  onSelectFiling,
  onSelectSubcategoryId,
  onSelectStatusId,
  onCreateCategory,
  onCreateSubcategory,
  onCreateStatus,
  onTagValuesChange,
  onAddItem,
  onAddItemInCategory,
  prominent = NOTE_PARTS,
}: ToolbarProps & { noteMode: boolean }) {
  const moreTriggerRef = useRef<HTMLButtonElement | null>(null)
  const [morePickerOpen, setMorePickerOpen] = useState(false)
  const [toolbarTagPickerOpen, setToolbarTagPickerOpen] = useState(false)
  const inToolbar = (part: EditorPart) => prominent.includes(part)

  const pickers = useItemPickers({
    form,
    userPresent,
    categories,
    tags,
    pendingTagLabels,
    createCategoryPending,
    createTagPending,
    onSelectFiling,
    onSelectSubcategoryId,
    onCreateCategory,
    onCreateSubcategory,
    onTagValuesChange,
  })
  const {
    selectedCategoryLabel,
    selectedSubcategoryLabel,
    selectedTagLabels,
    categoryPicker,
    subcategoryPicker,
    tagPicker,
  } = pickers
  const showFiling = inToolbar("filing")
  const addItemLabel =
    showFiling && selectedCategoryLabel
      ? `Add new note in current category ${[selectedCategoryLabel, selectedSubcategoryLabel].filter(Boolean).join(" › ")}`
      : "Add new note"
  const closeMoreDropdown = () => setMorePickerOpen(false)

  /** Each capability control changes its own slice of the form. */
  const patchForm = (patch: (current: TextCaptureFormState) => Partial<TextCaptureFormState>) =>
    setForm((current) => ({ ...current, ...patch(current) }))

  return (
    <div ref={noteMode ? measureNoteToolbar : undefined} className={styles.formToolbar}>
      <div className={styles.categoryControls}>
        <button
          type="button"
          className={styles.addItemButton}
          onClick={showFiling ? onAddItemInCategory : onAddItem}
          aria-label={addItemLabel}
          title={addItemLabel}
        >
          <Plus size={16} weight="bold" aria-hidden />
        </button>
        {showFiling && (
          <FilterablePicker
            variant="inline"
            value={selectedCategoryLabel}
            triggerIcon={
              <FolderOpen size={17} weight="regular" className={styles.propertyPickerIcon} />
            }
            onOpenChange={(open) => {
              if (open) closeMoreDropdown()
            }}
            {...categoryPicker}
          />
        )}
      </div>
      {showFiling && selectedSubcategoryLabel && (
        <FilterablePicker
          variant="inline"
          value={selectedSubcategoryLabel}
          triggerIcon={
            <FolderSimple size={16} weight="regular" className={styles.propertyPickerIcon} />
          }
          onOpenChange={(open) => {
            if (open) closeMoreDropdown()
          }}
          {...subcategoryPicker}
        />
      )}
      {inToolbar("status") && (
        <StatusPicker
          variant="inline"
          draft={form}
          statuses={statuses}
          pending={createStatusPending}
          disabled={!userPresent}
          onOpenChange={(open) => {
            if (open) closeMoreDropdown()
          }}
          onSelectStatusId={onSelectStatusId}
          onCreateStatus={onCreateStatus}
        />
      )}
      {/* Keep the multi-select open after removing the last tag. */}
      {inToolbar("tags") && (selectedTagLabels.length > 0 || toolbarTagPickerOpen) && (
        <FilterablePicker
          variant="inline"
          value={selectedTagLabels.join(", ")}
          triggerIcon={<Tag size={16} weight="regular" className={styles.propertyPickerIcon} />}
          disabled={!userPresent}
          open={toolbarTagPickerOpen}
          onOpenChange={(open) => {
            setToolbarTagPickerOpen(open)
            if (open) closeMoreDropdown()
          }}
          {...tagPicker}
        />
      )}
      {/* Dates also appear inline when set or prominent in this view. */}
      {(["due", "remind"] as const).map(
        (field) =>
          (isScheduleFieldExpanded(form, field) || inToolbar("schedule")) && (
            <ScheduleField
              key={field}
              field={field}
              draft={form}
              onChange={patchForm}
              collapsedAs="button"
            />
          ),
      )}

      <div className={styles.morePicker}>
        <button
          ref={moreTriggerRef}
          type="button"
          className={styles.moreTrigger}
          onClick={() => {
            setMorePickerOpen((open) => !open)
          }}
          disabled={!userPresent}
          aria-label="More note settings"
          aria-expanded={morePickerOpen}
          aria-haspopup="menu"
        >
          <DotsThree size={22} weight="bold" />
        </button>

        <Popup
          anchorRef={moreTriggerRef}
          className={styles.morePopup}
          open={morePickerOpen}
          onClose={closeMoreDropdown}
          placement={["top-end", "top-start", "bottom-end", "bottom-start"]}
          offset={6}
          role="menu"
        >
          {morePickerOpen && (
            <ItemOptionsPanel
              itemId={editingItemId}
              form={form}
              pickers={pickers}
              onScheduleChange={patchForm}
              onSelectStatusId={onSelectStatusId}
              onCreateStatus={onCreateStatus}
              onClose={closeMoreDropdown}
            />
          )}
        </Popup>
      </div>
    </div>
  )
}
