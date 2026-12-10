"use client"

import { useRouter } from "next/navigation"
import { isKind } from "@lib/db-items/contracts/item-kinds"
import { type KeyboardEvent, type ReactNode, useLayoutEffect, useRef } from "react"
import { Button, Text } from "@gravity-ui/uikit"
import { List, Plus } from "@phosphor-icons/react"
import { itemsSelectionPath, readItemsUrlSelection } from "@/lib/itemsUrlSelection"
import { FeedbackNotifications } from "@/components/items/FeedbackNotifications"
import { ResultsColumn } from "@/components/items/ResultsColumn"
import { WorkspaceActions } from "@/components/items/WorkspaceActions"
import { DeleteTagModal } from "@/components/items/modals/DeleteTagModal"
import { EditTagModal } from "@/components/items/modals/EditTagModal"
import { DeleteWorkspaceModal } from "@/components/items/modals/DeleteWorkspaceModal"
import { ItemGroupActionModal } from "@/components/items/modals/ItemGroupActionModal"
import { TRASH_RETENTION_DAYS } from "@lib/db-items/contracts/item-model"
import { FilterablePicker } from "@/components/ui/FilterablePicker"
import { useItemsAppStore } from "@/stores/itemsAppStore"
import { useItemsWorkspace } from "@/workspace/ItemsWorkspaceProvider"
import styles from "./AppShell.module.css"
import { ViewSwitcher } from "./ViewSwitcher"

/**
 * What every view shares: the workspace sidebar, notifications,
 * and the dialogs that act on the workspace. The active view renders as `children`
 * in the main column.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const router = useRouter()
  const {
    activeView,
    activateEntryInStore,
    activeEntry,
    activeForm,
    activeKey,
    activeWorkspaceId,
    anonymousSignInPending,
    applyItemGroupAction,
    authPending,
    authSession,
    authStatus,
    backupOperation,
    categories,
    categoryItemGroups,
    closeDeleteTag,
    closeIfDrawer,
    closeEditTag,
    contentRef,
    drawerMode,
    createCategoryPending,
    createWorkspaceCategory,
    deleteTagPending,
    deletingTag,
    editTagLabel,
    editTagPending,
    editingTag,
    embeddingMaintenancePending,
    errorMessage,
    acceptStoredItem,
    detachedConflict,
    keepEntryOverStoredItem,
    fallbackTagId,
    filingLabelFor,
    handleAddItemForCategory,
    handleAddItemForTag,
    handleCancelEdit,
    handleCloseOpenItem,
    handleConfirmDeleteTag,
    handleCreateWorkspace,
    handleRequestDeleteWorkspace,
    handleConfirmDeleteWorkspace,
    handleCancelDeleteWorkspace,
    workspaceDeletion,
    handleDownloadBackup,
    handleLogin,
    handleLogout,
    handleMaxOpenItemsChange,
    handleOpenItemFromResults,
    handlePasteUrlAsMarkdownChange,
    handleResizePointerCancel,
    handleResizePointerDown,
    handleResizePointerMove,
    handleResizePointerUp,
    handleRestoreBackup,
    handleItemRestored,
    handleRunEmbeddingMaintenance,
    handleSaveTag,
    handleSignup,
    handleSwitchWorkspace,
    identifier,
    itemsLoading,
    maxOpenItems,
    noStatusItems,
    openDeleteTag,
    openEditTag,
    openItemIds,
    openItems,
    phoneMode,
    password,
    pasteUrlAsMarkdown,
    preferredResultsColumnWidth,
    prepareItemGroupAction,
    resultsColumnStyle,
    resultsListVisible,
    resultsOverlayMounted,
    searchErrorMessage,
    searchItems,
    searchLoading,
    searchMode,
    selectedTag,
    sessionLoading,
    setEditTagLabel,
    setErrorMessage,
    setIdentifier,
    setPassword,
    setResultsListVisible,
    setSearchErrorMessage,
    setStartupRetryKey,
    setStatusMessage,
    startupErrorMessage,
    statusItemGroups,
    statusMessage,
    statuses,
    tagItemGroups,
    tags,
    updateResultsColumnWidth,
    user,
    workspaces,
  } = useItemsWorkspace()

  const workspaceMoveOpen = useItemsAppStore(
    (state) => state.itemGroupDialog?.intent === "move-to-workspace",
  )
  const sidebarRef = useRef<HTMLElement>(null)
  const showSidebarRef = useRef<HTMLButtonElement>(null)
  const sidebarToggleRef = useRef<HTMLButtonElement>(null)
  const drawerFocusTarget = useRef<"sidebar" | "opener" | null>(null)

  useLayoutEffect(() => {
    const target = drawerFocusTarget.current
    drawerFocusTarget.current = null
    if (target === "sidebar" && resultsListVisible) {
      const sidebarTarget = phoneMode ? sidebarToggleRef.current : sidebarRef.current
      sidebarTarget?.focus({ preventScroll: true })
    }
    if (target === "opener" && !resultsListVisible) {
      const opener = phoneMode ? sidebarToggleRef.current : showSidebarRef.current
      opener?.focus({ preventScroll: true })
    }
  }, [phoneMode, resultsListVisible])

  const openDrawer = () => {
    drawerFocusTarget.current = "sidebar"
    setResultsListVisible(true)
  }

  const phoneSidebarCollapsed = phoneMode && !resultsListVisible
  const toggleLabel = phoneSidebarCollapsed ? "Show notes list" : "Hide notes list"

  const closeDrawer = () => {
    drawerFocusTarget.current = "opener"
    setResultsListVisible(false)
  }

  const handleDrawerKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!drawerMode || !resultsListVisible || event.key !== "Escape" || event.defaultPrevented)
      return
    const target = event.target
    // Portaled popups handle their own Escape, even when it bubbles through this tree.
    if (!(target instanceof Element) || !sidebarRef.current?.contains(target)) return
    if (target.closest('[aria-haspopup][aria-expanded="true"]')) return
    event.preventDefault()
    closeDrawer()
  }

  if (authStatus === "loading" || sessionLoading || !user) {
    return (
      <div className={styles.page}>
        {startupErrorMessage ? (
          <div className={styles.startupState} role="alert">
            <Text variant="body-1" color="danger">
              {startupErrorMessage}
            </Text>
            <Button
              view="action"
              size="m"
              loading={anonymousSignInPending}
              onClick={() => setStartupRetryKey((key) => key + 1)}
            >
              Retry
            </Button>
            {readItemsUrlSelection().hasItemTarget ? (
              <Button href={window.location.pathname}>Open workspace</Button>
            ) : null}
          </div>
        ) : (
          <div className={styles.startupState} aria-live="polite">
            <Text variant="body-1" color="secondary">
              Loading…
            </Text>
          </div>
        )}
      </div>
    )
  }

  const activeWorkspace = workspaces.find(
    (workspace) => workspace.id === (activeWorkspaceId ?? workspaces[0]?.id),
  )
  const workspaceLabel = activeWorkspace?.label ?? "Workspace"

  const notificationEntry = activeEntry?.conflict
    ? activeEntry
    : (openItems.find((entry) => entry.conflict) ?? detachedConflict ?? activeEntry)

  return (
    <div className={styles.page}>
      <FeedbackNotifications
        key={notificationEntry?.uid}
        entry={notificationEntry}
        onAcceptStoredItem={acceptStoredItem}
        onKeepConflictingEdits={keepEntryOverStoredItem}
        statusMessage={statusMessage}
        errorMessage={errorMessage}
        searchErrorMessage={searchErrorMessage}
        onDismissStatus={() => setStatusMessage(null)}
        onDismissError={() => setErrorMessage(null)}
        onDismissSearchError={() => setSearchErrorMessage(null)}
      />

      <div
        className={styles.content}
        ref={contentRef}
        inert={backupOperation !== null || workspaceMoveOpen}
      >
        <div className={styles.editorColumn} inert={drawerMode && resultsListVisible}>
          {children}
        </div>

        {drawerMode && !phoneMode && !resultsListVisible && (
          <Button
            ref={showSidebarRef}
            view="flat"
            size="m"
            className={styles.showSidebar}
            aria-label="Show notes list"
            aria-expanded={false}
            aria-controls="notes-navigation"
            title="Show notes list"
            onClick={openDrawer}
          >
            <Button.Icon>
              <List className={styles.showSidebarIcon} size={20} aria-hidden />
            </Button.Icon>
          </Button>
        )}

        {resultsOverlayMounted && (
          <button
            type="button"
            className={`${styles.resultsOverlay} ${
              resultsListVisible ? "" : styles.resultsOverlayClosing
            }`}
            aria-hidden
            tabIndex={-1}
            onClick={closeDrawer}
          />
        )}

        <button
          type="button"
          className={styles.resizeHandle}
          aria-label="Resize notes list"
          title="Drag or use arrow keys to resize notes list"
          onPointerDown={handleResizePointerDown}
          onPointerMove={handleResizePointerMove}
          onPointerUp={handleResizePointerUp}
          onPointerCancel={handleResizePointerCancel}
          onKeyDown={(event) => {
            if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
              event.preventDefault()
              updateResultsColumnWidth(
                preferredResultsColumnWidth + (event.key === "ArrowLeft" ? 16 : -16),
              )
            }
          }}
        />

        <ResultsColumn
          visible={resultsListVisible}
          phoneMode={phoneMode}
          columnStyle={resultsColumnStyle}
          navigationRef={sidebarRef}
          onKeyDown={handleDrawerKeyDown}
          workspaceId={activeWorkspaceId}
          actions={
            <WorkspaceActions
              phoneMode={phoneMode}
              workspacePicker={
                <FilterablePicker
                  variant="prominent"
                  value={workspaceLabel}
                  triggerClassName={styles.outlinedSidebarControl}
                  triggerLabel="in"
                  triggerAriaLabel={`Current workspace, in ${workspaceLabel}`}
                  listboxAriaLabel="Workspace options"
                  options={workspaces}
                  selectedIds={activeWorkspace ? [activeWorkspace.id] : []}
                  onSelectOption={(workspace) => handleSwitchWorkspace(Number(workspace.id))}
                  onCreateOption={handleCreateWorkspace}
                  onDeleteOption={(workspace) =>
                    void handleRequestDeleteWorkspace(Number(workspace.id))
                  }
                  deleteOptionAriaLabel={(workspace) => `Delete workspace ${workspace.label}`}
                  emptyWithoutQueryMessage="No workspaces yet"
                  inputPlaceholder="Enter new workspace..."
                  placement={["bottom-start", "bottom-end", "top-start", "top-end"]}
                />
              }
              onDownloadBackup={handleDownloadBackup}
              onRestoreBackup={handleRestoreBackup}
              onItemRestored={handleItemRestored}
              user={user}
              isAnonymous={authSession?.user?.isAnonymous ?? false}
              pasteUrlAsMarkdown={pasteUrlAsMarkdown}
              onPasteUrlAsMarkdownChange={handlePasteUrlAsMarkdownChange}
              onLogout={handleLogout}
              maxOpenItems={maxOpenItems}
              onMaxOpenItemsChange={handleMaxOpenItemsChange}
              filingLabelFor={filingLabelFor}
              onSelectOpenItem={(key) => {
                activateEntryInStore(key)
                closeIfDrawer()
              }}
              onCloseOpenItem={handleCloseOpenItem}
              embeddingMaintenancePending={embeddingMaintenancePending}
              onRunEmbeddingMaintenance={(mode) => void handleRunEmbeddingMaintenance(mode)}
              identifier={identifier}
              password={password}
              onIdentifierChange={setIdentifier}
              onPasswordChange={setPassword}
              onLoginSubmit={handleLogin}
              onSignupSubmit={handleSignup}
              authPending={authPending}
              loginErrorMessage={authPending ? null : errorMessage}
              onDismissLoginError={() => setErrorMessage(null)}
            />
          }
          drawerToggle={
            drawerMode && (
              <Button
                ref={sidebarToggleRef}
                view="flat"
                size="m"
                onClick={phoneSidebarCollapsed ? openDrawer : closeDrawer}
                aria-label={toggleLabel}
                aria-expanded={resultsListVisible}
                aria-controls={phoneMode ? "notes-navigation-body" : "notes-navigation"}
                title={toggleLabel}
                className={styles.sidebarToggle}
              >
                <Button.Icon>
                  <List size={20} aria-hidden />
                </Button.Icon>
              </Button>
            )
          }
          newItemButton={
            <button
              type="button"
              aria-label="jot.new, add item"
              className={`${styles.outlinedSidebarControl} ${styles.newItemButton}`}
              onClick={() => {
                handleCancelEdit()
                closeIfDrawer()
              }}
            >
              <Plus size={16} weight="bold" aria-hidden />
              jot.new
            </button>
          }
          contentPicker={
            <ViewSwitcher
              triggerClassName={styles.outlinedSidebarControl}
              onChange={closeIfDrawer}
            />
          }
          tags={tags}
          itemsLoading={itemsLoading}
          categories={categories}
          createCategoryPending={createCategoryPending}
          onCreateCategory={createWorkspaceCategory}
          statuses={statuses}
          statusItemGroups={statusItemGroups}
          activeStatusId={activeForm.selectedStatusId}
          fallbackTagId={fallbackTagId}
          selectedTag={selectedTag}
          searchMode={searchMode}
          searchItems={searchItems}
          searchLoading={searchLoading}
          categoryItemGroups={categoryItemGroups}
          noStatusItems={noStatusItems}
          tagItemGroups={tagItemGroups}
          activeItemId={activeEntry?.itemId ?? null}
          openItemIds={openItemIds}
          activeKey={activeKey}
          activeCategoryId={activeForm.selectedCategoryId}
          activeSubcategoryId={activeForm.selectedSubcategoryId}
          activeTagIds={activeForm.selectedTagIds}
          onEditItem={(item) => {
            handleOpenItemFromResults(item)
            if (activeView.kind === "time" && !isKind(item, "time")) {
              router.push(
                itemsSelectionPath(
                  window.location.href,
                  {
                    itemUid: item.uid,
                    categoryId: null,
                    subcategoryId: null,
                    tagIds: [],
                  },
                  "/",
                ),
              )
            }
          }}
          onAddItemForCategory={handleAddItemForCategory}
          onAddItemForTag={handleAddItemForTag}
          onEditTag={openEditTag}
          onDeleteTag={openDeleteTag}
        />
      </div>

      {workspaceDeletion && (
        <DeleteWorkspaceModal
          workspace={workspaceDeletion.workspace}
          items={workspaceDeletion.items}
          retentionDays={TRASH_RETENTION_DAYS}
          pending={workspaceDeletion.pending}
          error={workspaceDeletion.error}
          onClose={handleCancelDeleteWorkspace}
          onConfirm={() => void handleConfirmDeleteWorkspace()}
        />
      )}
      {user !== null && activeWorkspaceId !== null && (
        <ItemGroupActionModal
          userId={user.id}
          workspaceId={activeWorkspaceId}
          categories={categories}
          workspaces={workspaces}
          prepare={prepareItemGroupAction}
          applied={applyItemGroupAction}
          onError={setErrorMessage}
        />
      )}

      <EditTagModal
        tag={editingTag}
        label={editTagLabel}
        onLabelChange={setEditTagLabel}
        onClose={closeEditTag}
        onSave={() => void handleSaveTag()}
        pending={editTagPending}
      />

      <DeleteTagModal
        tag={deletingTag}
        onClose={closeDeleteTag}
        onConfirm={() => void handleConfirmDeleteTag()}
        pending={deleteTagPending}
      />
    </div>
  )
}
