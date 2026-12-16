"use client"

import { useEffect, useRef, useState } from "react"
import { Button, Modal, Select, Text, TextInput } from "@gravity-ui/uikit"
import type { CategoryRecord, WorkspaceRecord } from "@lib/db-items"
import type {
  ItemGroupAction,
  ItemGroupActionResponse,
  ItemGroupPreview,
  ItemGroupSelection,
} from "@lib/db-items/contracts/item-group-actions"
import { getCategoryNameError } from "@lib/db-items/contracts/category-name"
import { readJson, getErrorMessage, RequestError } from "@/lib/api"
import {
  FilterablePickerPopup,
  type FilterablePickerOption,
} from "@/components/ui/FilterablePickerPopup"
import { normalizeLabel } from "@/lib/strings"
import { describeItemGroupContents, planGroupMove } from "@/lib/itemGroupActions"
import { useItemsAppStore } from "@/stores/itemsAppStore"
import { useWorkspaceStore } from "@/stores/workspaceStore"
import styles from "./ItemGroupActionModal.module.css"

interface Props {
  userId: number
  workspaceId: number
  categories: CategoryRecord[]
  workspaces: WorkspaceRecord[]
  prepare: (signal?: AbortSignal) => Promise<void>
  applied: (result: ItemGroupActionResponse, signal?: AbortSignal) => Promise<void>
  onError: (message: string) => void
}

/** A move destination as a select value; the top level has no category id. */
const TOP_LEVEL = "top"
const CREATE_WORKSPACE = "create-workspace"
const DIRECT_ACTION_TIMEOUT_MS = 10_000
const DIRECT_ACTION_PROGRESS_DELAY_MS = 1_000

async function submitItemGroupAction(
  selection: ItemGroupSelection,
  snapshot: string,
  action: ItemGroupAction,
  signal?: AbortSignal,
) {
  const response = await fetch("/api/item-groups", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ selection, snapshot, action }),
    signal,
  })
  return readJson<ItemGroupActionResponse>(response)
}

/** The destination picker and group modals share preparation, preview, and execution. */
export function ItemGroupActionModal({
  userId,
  workspaceId,
  categories,
  workspaces,
  prepare,
  applied,
  onError,
}: Props) {
  const dialog = useItemsAppStore((state) => state.itemGroupDialog)
  const setDialog = useItemsAppStore((state) => state.setItemGroupDialog)
  const [preview, setPreview] = useState<ItemGroupPreview | null>(null)
  const [categoryDeleteConfirmation, setCategoryDeleteConfirmation] = useState<typeof dialog>(null)
  const [actionProgress, setActionProgress] = useState<{
    dialog: NonNullable<typeof dialog>
    cancel?: () => void
  } | null>(null)
  const [label, setLabel] = useState("")
  const pickerInputRef = useRef<HTMLInputElement>(null)
  const [destination, setDestination] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [retry, setRetry] = useState<{ dialog: NonNullable<typeof dialog> } | null>(null)
  const prepareRef = useRef(prepare)
  const appliedRef = useRef(applied)
  const onErrorRef = useRef(onError)
  prepareRef.current = prepare
  appliedRef.current = applied
  onErrorRef.current = onError
  const contextRef = useRef({ userId, workspaceId })
  contextRef.current = { userId, workspaceId }

  useEffect(() => {
    setLabel(
      dialog && dialog.intent !== "move-to-workspace" && dialog.target.kind !== "uncategorized"
        ? dialog.label
        : "",
    )
    setDestination(null)
  }, [dialog])

  useEffect(() => {
    if (!dialog) return
    const itemMove = "action" in dialog ? dialog : null
    if (itemMove && itemMove.sourceWorkspaceId !== workspaceId) {
      setDialog(null)
      return
    }
    let active = true
    const selection = { workspaceId, target: dialog.target }
    const skipPromptIfEmpty =
      dialog.intent === "delete" && dialog.target.kind === "category" && retry?.dialog !== dialog
    const isCurrent = () => active && useItemsAppStore.getState().itemGroupDialog === dialog
    const controller = skipPromptIfEmpty || itemMove ? new AbortController() : undefined
    let phase: "checking" | "submitting" | "refreshing" = "checking"
    const cancel = () => {
      if (!isCurrent() || phase !== "checking") return
      controller?.abort()
      setDialog(null)
    }
    const progressTimer =
      controller &&
      window.setTimeout(() => {
        if (isCurrent())
          setActionProgress({ dialog, cancel: phase === "checking" ? cancel : undefined })
      }, DIRECT_ACTION_PROGRESS_DELAY_MS)
    const deadline =
      controller &&
      window.setTimeout(() => {
        controller.abort()
        if (!isCurrent()) return
        const messages = itemMove
          ? {
              checking: "Checking the item timed out. Try moving it again.",
              submitting: "The move timed out. Reload Notes to check the item's workspace.",
              refreshing: "The item moved. Reload Notes to refresh the workspace.",
            }
          : {
              checking: "Checking the category timed out. Try Delete again.",
              submitting:
                "The delete request timed out. Reload Notes to check whether the category was deleted.",
              refreshing: "The category was deleted. Reload Notes to refresh the workspace.",
            }
        onErrorRef.current(messages[phase])
        setDialog(null)
      }, DIRECT_ACTION_TIMEOUT_MS)
    setPreview(null)
    setError(null)
    setPending(true)
    void (async () => {
      await prepareRef.current(controller?.signal)
      if (!isCurrent()) return
      const response = await fetch("/api/item-groups", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selection }),
        signal: controller?.signal,
      })
      const next = await readJson<ItemGroupPreview>(response)
      if (!isCurrent()) return
      if (dialog.intent === "move-to-workspace" && next.itemCount === 0)
        throw new Error("There are no items to move.")
      // An item move already has a destination. Use the snapshot taken after
      // settling edits, with the workspace inert until the move is applied.
      const directAction: ItemGroupAction | undefined =
        skipPromptIfEmpty && next.itemCount === 0
          ? { kind: "delete", deleteItems: false }
          : itemMove?.action
      if (directAction) {
        phase = "submitting"
        setActionProgress((current) => (current?.dialog === dialog ? { dialog } : current))
        const result = await submitItemGroupAction(
          selection,
          next.snapshot,
          directAction,
          controller?.signal,
        )
        phase = "refreshing"
        const workspace = useWorkspaceStore.getState()
        if (workspace.user?.id === userId && workspace.activeWorkspaceId === workspaceId)
          await appliedRef.current(result, controller?.signal)
        if (isCurrent()) setDialog(null)
        return
      }
      if (skipPromptIfEmpty) setCategoryDeleteConfirmation(dialog)
      setPreview(next)
    })()
      .catch((cause) => {
        if (!isCurrent()) return
        if (dialog.intent === "move-to-workspace" || skipPromptIfEmpty) {
          onErrorRef.current(getErrorMessage(cause))
          setDialog(null)
        } else setError(getErrorMessage(cause))
      })
      .finally(() => {
        window.clearTimeout(progressTimer)
        window.clearTimeout(deadline)
        if (controller)
          setActionProgress((current) => (current?.dialog === dialog ? null : current))
        if (active) setPending(false)
      })
    return () => {
      active = false
      window.clearTimeout(progressTimer)
      // A request that was already sent can commit after another group action opens.
      // Let it reconcile the workspace before its deadline.
      if (phase === "checking") {
        window.clearTimeout(deadline)
        controller?.abort()
      }
    }
  }, [dialog, userId, workspaceId, retry, setDialog])

  if (!dialog) return null
  if (
    "action" in dialog ||
    (dialog.intent === "delete" &&
      dialog.target.kind === "category" &&
      categoryDeleteConfirmation !== dialog)
  ) {
    if (actionProgress?.dialog !== dialog) return null
    const { cancel } = actionProgress
    const actionLabel = "action" in dialog ? "Moving item…" : "Deleting category…"
    const checkLabel = "action" in dialog ? "Checking item…" : "Checking category…"
    return (
      <div className={styles.actionProgress}>
        <Text role="status">{cancel ? checkLabel : actionLabel}</Text>
        {cancel && <Button onClick={cancel}>Cancel</Button>}
      </div>
    )
  }
  const execute = async (action: ItemGroupAction) => {
    if (!preview || pending) return
    setPending(true)
    setError(null)
    const isCurrent = () =>
      contextRef.current.userId === userId &&
      contextRef.current.workspaceId === workspaceId &&
      useItemsAppStore.getState().itemGroupDialog === dialog
    try {
      const result = await submitItemGroupAction(
        { workspaceId, target: dialog.target },
        preview.snapshot,
        action,
      )
      if (!isCurrent()) return
      await appliedRef.current(result)
      if (
        contextRef.current.userId === userId &&
        useItemsAppStore.getState().itemGroupDialog === dialog
      )
        setDialog(null)
    } catch (cause) {
      if (!isCurrent()) return
      if (dialog.intent === "move-to-workspace") {
        onErrorRef.current(getErrorMessage(cause))
        setDialog(null)
        return
      }
      setError(getErrorMessage(cause))
      // Never replay a broad selector after a timeout or conflict. The next
      // attempt requires another preview and an explicit confirmation.
      if (!(cause instanceof RequestError) || cause.status !== 400) setPreview(null)
    } finally {
      if (isCurrent()) setPending(false)
    }
  }

  if (dialog.intent === "move-to-workspace") {
    const query = normalizeLabel(label)
    const exact = workspaces.find((workspace) => normalizeLabel(workspace.label) === query)
    const inputError = exact?.id === workspaceId ? "Choose a different workspace." : null
    const options: FilterablePickerOption[] = workspaces.filter(
      (workspace) =>
        workspace.id !== workspaceId && normalizeLabel(workspace.label).includes(query),
    )
    if (query && !exact) options.push({ id: CREATE_WORKSPACE, label: `Create “${query}”` })
    const closePicker = () => {
      if ((!pending || !preview) && useItemsAppStore.getState().itemGroupDialog === dialog) {
        setDialog(null)
      }
    }
    const submit = () => {
      if (!query || inputError) return
      void execute(
        exact
          ? { kind: "move-to-workspace", destinationWorkspaceId: exact.id }
          : { kind: "move-to-workspace", destinationWorkspaceLabel: query },
      )
    }
    return (
      <FilterablePickerPopup
        anchorRef={dialog.anchorRef}
        open
        onClose={closePicker}
        placement={["bottom-end", "top-end", "bottom-start", "top-start"]}
        listboxAriaLabel="Destination workspaces"
        description={
          preview && dialog.target.kind !== "item"
            ? `Move the whole group (${describeItemGroupContents(preview)}).`
            : undefined
        }
        options={options}
        disabled={pending && preview !== null}
        input={{
          ref: pickerInputRef,
          value: label,
          placeholder: "Find or create workspace",
          submitDisabled: !preview,
          error: inputError,
          onChange: setLabel,
          onKeyDown: (event) => {
            if (event.key === "Escape") {
              event.preventDefault()
              closePicker()
            } else if (event.key === "Enter") {
              event.preventDefault()
              submit()
            }
          },
          onSubmit: submit,
        }}
        onSelectOption={({ id }) => {
          if (id === CREATE_WORKSPACE) submit()
          else void execute({ kind: "move-to-workspace", destinationWorkspaceId: Number(id) })
        }}
      />
    )
  }

  const uncategorized = dialog.target.kind === "uncategorized"
  const noun = dialog.target.kind === "subcategory" ? "subcategory" : "category"
  const renaming = dialog.intent === "rename"
  const moving = dialog.intent === "move"
  const movePlan = moving ? planGroupMove(categories, dialog.target) : null
  const moveOption =
    movePlan?.options.find(
      (option) =>
        (option.categoryId === null ? TOP_LEVEL : String(option.categoryId)) === destination,
    ) ?? null
  const normalizedLabel = label.trim().toLocaleLowerCase()
  const nameError = getCategoryNameError(label)
  const existing = categories.find((category) => category.label === normalizedLabel)
  const sameName = !uncategorized && normalizedLabel === dialog.label
  const close = () => {
    if (!pending) setDialog(null)
  }
  return (
    <Modal open onClose={close}>
      <div className={styles.modalBody} style={{ maxWidth: 440 }}>
        <Text variant="subheader-2">
          {renaming
            ? `Rename ${dialog.label}`
            : moving
              ? `Move ${dialog.label}`
              : uncategorized
                ? "Delete uncategorized items?"
                : `Delete ${dialog.label}?`}
        </Text>
        {preview && dialog.target.kind !== "item" && (
          <Text variant="body-1">
            {describeItemGroupContents(preview)} in this group across the whole workspace. Display
            filters do not limit this action.
          </Text>
        )}
        {renaming && (
          <>
            <TextInput
              autoFocus
              size="m"
              value={label}
              disabled={pending}
              onUpdate={setLabel}
              placeholder={noun === "subcategory" ? "Subcategory name" : "Category name"}
              validationState={nameError ? "invalid" : undefined}
              errorMessage={nameError ?? undefined}
            />
            {uncategorized && (
              <Text variant="body-1" color="secondary">
                {existing
                  ? `Move these items into the existing “${existing.label}” category.`
                  : "Create this category and move these items into it."}{" "}
                Future notes without a category will still be uncategorized.
              </Text>
            )}
          </>
        )}
        {moving && movePlan && (
          <>
            {movePlan.blocked ? (
              <Text variant="body-1" color="secondary">
                {movePlan.blocked}
              </Text>
            ) : (
              <Select
                size="m"
                view="clear"
                width="max"
                placeholder="Choose where it goes"
                disabled={pending}
                value={destination === null ? [] : [destination]}
                onUpdate={(values) => setDestination(values[0] ?? null)}
                options={movePlan.options.map((option) => ({
                  value: option.categoryId === null ? TOP_LEVEL : String(option.categoryId),
                  content: option.label,
                }))}
              />
            )}
            {moveOption && (
              <Text variant="body-1" color={moveOption.conflict ? "danger" : "secondary"}>
                {moveOption.conflict ??
                  (moveOption.categoryId === null
                    ? `“${dialog.label}” becomes a category. Its items keep it as their category.`
                    : noun === "subcategory"
                      ? `“${dialog.label}” becomes a subcategory of “${moveOption.label}”, and its items move with it.`
                      : `“${dialog.label}” becomes a subcategory of “${moveOption.label}”. Its items keep it as their subcategory.`)}
              </Text>
            )}
          </>
        )}
        {!renaming && !moving && preview && (
          <>
            {!uncategorized && (
              <Text variant="body-1" color="secondary">
                {noun === "subcategory"
                  ? "Keeping items removes only this subcategory. Its items stay in the category."
                  : "Keeping items removes only this category. Its items become uncategorized."}
                {preview.subcategoryCount > 0
                  ? ` Its ${preview.subcategoryCount === 1 ? "subcategory is" : `${preview.subcategoryCount} subcategories are`} deleted with it.`
                  : ""}
              </Text>
            )}
            <Text variant="body-1" color="secondary">
              Deleted items go to the trash. Empty taxonomy and an empty source workspace are
              removed.
            </Text>
          </>
        )}
        {error && (
          <Text color="danger" role="alert">
            {error}
          </Text>
        )}
        <div className={styles.modalActions}>
          {!preview && !pending && (
            <Button onClick={() => setRetry({ dialog })}>Refresh preview</Button>
          )}
          {moving ? (
            <Button
              view="action"
              loading={pending}
              disabled={!preview || !moveOption || Boolean(moveOption.conflict)}
              onClick={() =>
                moveOption && void execute({ kind: "move", categoryId: moveOption.categoryId })
              }
            >
              Move {noun}
            </Button>
          ) : renaming ? (
            <Button
              view="action"
              loading={pending}
              disabled={
                !preview ||
                !normalizedLabel ||
                Boolean(nameError) ||
                sameName ||
                (uncategorized && preview.itemCount === 0)
              }
              onClick={() => void execute({ kind: "rename", label: normalizedLabel })}
            >
              {uncategorized ? "Move items to category" : `Rename ${noun}`}
            </Button>
          ) : (
            <>
              {!uncategorized && (
                <Button
                  loading={pending}
                  disabled={!preview}
                  onClick={() => void execute({ kind: "delete", deleteItems: false })}
                >
                  Delete {noun}, keep items
                </Button>
              )}
              <Button
                view="outlined-danger"
                loading={pending}
                disabled={!preview || (uncategorized && preview.itemCount === 0)}
                onClick={() => void execute({ kind: "delete", deleteItems: true })}
              >
                {uncategorized
                  ? "Delete all items in this group"
                  : `Delete ${noun} and all its items`}
              </Button>
            </>
          )}
          <Button view="flat" disabled={pending} onClick={close}>
            Cancel
          </Button>
        </div>
      </div>
    </Modal>
  )
}
