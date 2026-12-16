"use client"

import type { ItemRecord, StatusRecord } from "@lib/db-items"
import { Button, Modal } from "@gravity-ui/uikit"
import { Plus } from "@phosphor-icons/react"
import { hasText } from "@lib/db-items/contracts/item-capabilities"
import { useEffect, useMemo, useRef, useState } from "react"
import { itemListLabel } from "@/capabilities/draftParts"
import { ItemEditor } from "@/components/items/ItemEditor"
import { itemFilingLabel } from "@/lib/itemFiling"
import { selectActiveEntry, useItemsAppStore } from "@/stores/itemsAppStore"
import { useItemsWorkspace } from "@/workspace/ItemsWorkspaceProvider"
import { dueLabel, isOverdue, taskGroups } from "./taskLists"
import styles from "./TasksView.module.css"

const DRAG_TYPE = "application/x-item-id"

/**
 * The `task` view shows the workspace's tasks in lists grouped by status.
 * A card opens the shared editor in a dialog over the list, so its text is the text
 * the `note` view edits.
 */
export function TasksView() {
  const {
    activeEntry,
    handleCloseOpenItem,
    handleOpenItemFromResults,
    openDraftEntry,
    handleSetItemStatus,
    matchesSelectedTag,
    statuses,
    viewItems,
  } = useItemsWorkspace()

  const workspaceMoveOpen = useItemsAppStore(
    (state) => state.itemGroupDialog?.intent === "move-to-workspace",
  )

  // An open request shows the selected entry, even if it was already active.
  // Closing an entry can activate a different one without opening its editor.
  const openRequestCount = useItemsAppStore((state) => state.openRequestCount)
  const seenOpenRequests = useRef(openRequestCount)
  const [editorUid, setEditorUid] = useState<string | null>(null)
  useEffect(() => {
    if (openRequestCount === seenOpenRequests.current) return
    seenOpenRequests.current = openRequestCount
    // A workspace can reuse another workspace's draft key. The UID identifies the draft.
    setEditorUid(selectActiveEntry(useItemsAppStore.getState())?.uid ?? null)
  }, [openRequestCount])
  // The editor waits for this view to take the entry over. Until edits made under
  // another view are stored, that view's rule still applies to it, so it stays out
  // of this editor and the list stays up.
  const editorOpen =
    editorUid !== null && activeEntry?.uid === editorUid && activeEntry.view === "task"
  const editorAction = activeEntry?.itemId == null ? "Add" : "Edit"
  const editorType = activeEntry?.form.selectedStatusId == null ? "item" : "task"
  const [searchRevealReady, setSearchRevealReady] = useState(false)
  useEffect(() => {
    if (!editorOpen) setSearchRevealReady(false)
  }, [editorOpen])

  const modalContentRef = useRef<HTMLDivElement | null>(null)
  const handleEditorDialogOpened = () => {
    // CodeMirror needs the dialog's final bounds to scroll a match into view.
    setSearchRevealReady(true)
    const modal = modalContentRef.current
    // The modal may take focus while appearing with an already loaded editor.
    // Honor the editor request once visible if focus is still on the dialog itself.
    if (editorOpen && activeEntry.autofocus && document.activeElement === modal) {
      modal?.querySelector<HTMLElement>(".cm-content")?.focus({ preventScroll: true })
    }
  }

  // Overdue is relative to now, so the clock moves while the view stays open.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [])

  const tasks = useMemo(() => viewItems.filter(matchesSelectedTag), [matchesSelectedTag, viewItems])
  const groups = useMemo(() => taskGroups(tasks, statuses), [statuses, tasks])

  const openTask = (task: ItemRecord) => handleOpenItemFromResults(task)
  const closeEditor = () => {
    setEditorUid(null)
    if (!editorOpen) return
    if (activeEntry.revealText) {
      useItemsAppStore.getState().patchEntry(activeEntry.key, { revealText: null })
    }
    if (activeEntry.itemId === null && !hasText(activeEntry.form.description)) {
      handleCloseOpenItem(activeEntry.key)
    }
  }

  const moveTask = (taskId: number, statusId: number) => {
    const task = tasks.find((candidate) => candidate.id === taskId)
    if (task) void handleSetItemStatus(task, statusId)
  }

  return (
    <div className={styles.view}>
      <div className={styles.groups}>
        {groups.length === 0 && (
          <p className={styles.empty}>Add a status to start grouping tasks.</p>
        )}
        {groups.map((group) => (
          <TaskGroupView
            key={group.status?.id ?? "none"}
            status={group.status}
            tasks={group.items}
            onOpen={openTask}
            now={now}
            onDropTask={moveTask}
            onAdd={(statusId) => openDraftEntry({ statusId, tagIds: [], categoryId: null })}
          />
        ))}
      </div>

      <Modal
        open={editorOpen}
        onClose={closeEditor}
        floatingRef={modalContentRef}
        onTransitionInComplete={handleEditorDialogOpened}
        disableOutsideClick={workspaceMoveOpen}
        disableEscapeKeyDown={workspaceMoveOpen}
        aria-label={`${editorAction} ${editorType}`}
      >
        <div className={styles.editorDialog} inert={workspaceMoveOpen}>
          {editorOpen && (
            <ItemEditor onClose={closeEditor} allowSearchReveal={searchRevealReady} />
          )}
        </div>
      </Modal>
    </div>
  )
}

function TaskGroupView({
  status,
  tasks,
  now,
  onOpen,
  onDropTask,
  onAdd,
}: {
  status: StatusRecord | null
  tasks: ItemRecord[]
  now: number
  onOpen: (task: ItemRecord) => void
  onDropTask: (taskId: number, statusId: number) => void
  onAdd: (statusId: number) => void
}) {
  const [dropTarget, setDropTarget] = useState(false)
  const label = status?.label ?? "Other"

  return (
    <section
      className={`${styles.group} ${dropTarget ? styles.groupDropTarget : ""}`}
      aria-label={label}
      onDragOver={(event) => {
        if (!status || !event.dataTransfer.types.includes(DRAG_TYPE)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = "move"
        setDropTarget(true)
      }}
      onDragLeave={() => setDropTarget(false)}
      onDrop={(event) => {
        setDropTarget(false)
        if (!status || !event.dataTransfer.types.includes(DRAG_TYPE)) return
        event.preventDefault()
        onDropTask(Number(event.dataTransfer.getData(DRAG_TYPE)), status.id)
      }}
    >
      <header className={styles.groupHeader}>
        <h2>{label}</h2>
        {status && (
          <Button
            view="flat"
            size="s"
            aria-label={`Add a task to ${label}`}
            title={`Add a task to ${label}`}
            onClick={() => onAdd(status.id)}
          >
            <Plus size={16} aria-hidden />
          </Button>
        )}
      </header>
      <div className={styles.cards} role="list">
        {tasks.map((task) => (
          <TaskCard key={task.id} task={task} now={now} onOpen={onOpen} />
        ))}
      </div>
    </section>
  )
}

function TaskCard({
  task,
  now,
  onOpen,
}: {
  task: ItemRecord
  now: number
  onOpen: (task: ItemRecord) => void
}) {
  const title = itemListLabel(task)
  const due = dueLabel(task)
  const filing = itemFilingLabel(task)

  return (
    <div
      role="listitem"
      className={styles.card}
      draggable
      onDragStart={(event) => {
        event.dataTransfer.setData(DRAG_TYPE, String(task.id))
        event.dataTransfer.effectAllowed = "move"
      }}
    >
      <button
        type="button"
        className={styles.cardButton}
        onClick={() => onOpen(task)}
        aria-label={`Open task: ${title}`}
      >
        <span className={styles.cardTitle}>{title}</span>
        <span className={styles.cardMeta}>
          {due && (
            <span className={isOverdue(task, now) ? styles.overdue : undefined}>Due {due}</span>
          )}
          {filing && <span>{filing}</span>}
        </span>
      </button>
    </div>
  )
}
