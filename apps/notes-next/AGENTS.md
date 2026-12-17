# `notes-next`

Next.js 16 web app for the Notes product. Serves the React UI and the REST API. This package is deployed to Railway.

## Key directories

```
app/                        — Next.js App Router: pages, layouts, API routes only
  layout.tsx                — root layout with ThemeProvider (Gravity UI) + MantineProvider
  (workspace)/              — route group for every view of the workspace's items
    layout.tsx              — ItemsWorkspaceProvider + AppShell around the view's page
    page.tsx                — `/`, the `note` view
    tasks/page.tsx          — `/tasks`, the `task` view
    time/page.tsx           — `/time`, the `time` view
  providers.tsx             — client-side providers
  globals.css
  embeddings/               — debug page for testing Jina embeddings
  search/                   — redirect -> /
  api/
    _lib/
      items-app-route-handlers.ts   — shared route handler factories (auth-bound)
      authenticated-user.ts         — maps the NextAuth session cookie to an item-service user id
    auth/
      [...nextauth]/        — Auth.js (NextAuth) sign-in routes for the web UI
      token/                — POST (credentials -> bearer token for API clients), DELETE (revoke)
    anon-session/
      merge-token/          — POST (anonymous session mints a signed merge token)
      merge/                — POST (real session merges anonymous data using the token)
      claim/                — POST (anonymous session upgrades itself into a permanent account in place)
    bootstrap/              — GET (user/workspaces + one workspace snapshot for startup/switching)
    backup/                 — GET (JSON download), POST (validated atomic merge into permanent account)
    session/                — GET (authenticated user), PATCH (preferences)
    items/                  — GET (list), POST (create), PATCH (patch the named fields), DELETE (to the trash)
    items/model/            — GET (the item model; public)
    items/trash/            — GET (a page), POST (restore one), DELETE (purge one or all)
    items/journal/          — POST (move an item's text into the entry its journal day already has)
    tags/                   — GET (list), POST (create)
    categories/             — GET (list), POST (create), PATCH, DELETE
    statuses/               — workspace-scoped GET/POST/PATCH/DELETE
    workspaces/             — user-scoped GET/POST/PATCH/DELETE
    items/search/           — POST (semantic search)
    items/maintenance/
      embeddings/           — POST (backfill/repair missing or stale embeddings)
    embeddings/
      debug/                — POST (standalone Jina debug route for /embeddings page)
    health/                 — GET (liveness probe)

src/                        — non-route code (import with "@/..." alias)
  workspace/                — the workspace session shared by every view
    ItemsWorkspaceProvider.tsx       — runs the controller once and provides it as `useItemsWorkspace()`
    useItemsWorkspaceController.ts   — composes the hooks below, in dependency order
    useWorkspaceState.ts    — state, refs, and store subscriptions the other hooks share
    useResultsColumnLayout.ts — sidebar width and drawer layout
    useWorkspaceData.ts     — applying loaded data, cache writes, preference saves
    useItemSaveEngine.ts    — connects the save engine to workspace state, autosave, and browser events
    useOpenItemEntries.ts   — opening, closing, and editing entries of the open-item ring
    useItemLists.ts         — the active view's items, search, and sidebar groups
    useSessionLifecycle.ts  — `restoreSession`, anonymous sign-in, startup
    useAccountActions.ts    — login, signup, logout, workspace switching, backup
    useTaxonomyActions.ts   — category, subcategory, status, tag, and group actions
  views/
    registry.ts             — `ITEM_VIEWS`: each view's kind, selection rule, and route
    notes/NotesView.tsx     — the `note` view: one full-height editor for the active entry
    tasks/TasksView.tsx     — the `task` view: status groups with task cards
    tasks/taskLists.ts      — pure grouping and ordering rules for tasks
    time/TimeView.tsx       — the `time` view: the timeline at four ranges, and the block form
    time/timeLayout.ts      — pure range, clipping, overlap, and summary rules for the timeline
  capabilities/             — one module per thing an item can hold
    types.ts                — `ItemDraftPart` and `DraftControlProps`
    draftParts.ts           — composes the parts into the draft, the save request, and list labels
    taxonomy.ts             — filing and tags parts
    text/, schedule/, status/ — each capability's draft part and editor control
    day/                    — the journal day's draft part; nothing edits it yet
    time/                   — the time block's draft part; the time view's form edits it
  components/
    shell/
      AppShell.tsx          — sidebar, dialogs, and notifications around a view
      AppShell.module.css   — shell layout CSS module
      ViewSwitcher.tsx      — sidebar picker for the registered views
    items/                  — components shared by the shell and the views
      WorkspaceActions.tsx      — sidebar add, recent notes, and account controls
      FeedbackNotifications.tsx
      ResultsColumn.tsx     — notes sidebar (categories, tags, note actions)
      ItemResultsList.tsx
      TextCaptureForm.tsx
      ItemEditor.tsx        — TextCaptureForm bound to an open-ring entry (or the active entry by default); shared by every view
      modals/
        ItemGroupActionModal.tsx
        EditTagModal.tsx
        DeleteTagModal.tsx
        TrashModal.tsx      — the user's deleted items: restore, delete forever, empty; opened from the account menu
    ui/
      icons/                — small inline SVG icons
  hooks/                    — shared React hooks (useSidebarDrawer, useAutoDismissStatus,
                              useOpenItemsAutosave)
  lib/                      — shared utilities (api, dates, strings, itemDraft,
                              itemsCache, openItemsStorage)
    saveEngine.ts           — item saves, exit keepalive, conflicts, and reopening a detached save
  stores/                   — Zustand stores: itemsAppStore (open-item ring, sidebar and
                              dialog state), workspaceStore (account, workspaces, items,
                              vocabulary), and the pure open-item ring reducers (openItems)
  types/                    — shared types (TextCaptureFormState, EmbeddingMaintenanceMode, ...)
  constants/                — shared constants
```

## File and folder conventions

- **Routes vs. shared code.** `app/` is reserved for Next.js App Router (pages, layouts, API route handlers). All other React components, hooks, utilities, types, and constants belong under `src/`.
- **New pages.** Add new pages as `app/<route>/page.tsx` and keep the bulk of their implementation (components, hooks, utilities) under `src/` so they can be shared. Feature-scoped components live under `src/components/<feature>/`.
- **Component file names use `PascalCase.tsx`** (e.g. `TextCaptureForm.tsx`), matching the exported component. Non-component files (hooks, utilities, types, constants) use `camelCase.ts` or `kebab-case.ts`.
- **Path alias.** `tsconfig.json` maps `@/*` to `./src/*`. Prefer `@/components/...`, `@/lib/...`, etc. over deep relative paths.

## Architecture

The app is a shell around views. `app/(workspace)/layout.tsx` mounts
`ItemsWorkspaceProvider` and `AppShell` once; they stay mounted while the user moves
between views, so the session, the open-item ring, and pending saves carry across.

- **Workspace.** `useItemsWorkspaceController` composes the hooks in `src/workspace/`.
  Each hook takes the outputs of the hooks before it and returns the names it declares;
  the provider exposes them all through `useItemsWorkspace()`. A hook may depend only
  on hooks earlier in the controller. `workspaceStore` holds everything loaded from the
  server; the workspace hooks are its only writers.
- **Views.** A view is a screen over some of the workspace's items, named after a kind (`@lib/db-items/contracts/item-kinds`).
  `src/views/registry.ts` lists them: `note` at `/`, `task` at `/tasks`, and `time` at `/time`. To add one,
  give the kind a lowercase, singular name, register its view, and add a page under
  `app/(workspace)/`. The content-type picker displays each view's kind key. The workspace keeps every item of the active workspace;
  `useItemLists` selects the main view's items by kind. The sidebar groups and searches
  all workspace items in every view. A task has a calendar icon, a time block has
  a clock, and an item that qualifies for both has both icons. Opening an item
  without a time block from the timeline's sidebar opens the note editor.
  Every view edits through `ItemEditor`. Notes keeps one CodeMirror instance per
  open entry in the same full-height grid cell. Only the active entry is visible
  and interactive. Each editor retains its own undo history, selection and scroll
  position while mounted. A single toolbar follows the active entry, keyed by UID.
  Long text scrolls inside CodeMirror. The browser handles the keyboard, selection
  and caret visibility. An explicit open or add can focus the editor once in the
  requesting view. A text refresh or passive view change leaves focus alone. Notes highlights
  search matches without moving the viewport. The note editor keeps a writable
  final line outside the saved text. The toolbar floats at the bottom right.
  Only its controls intercept taps. The final line shares the toolbar's top row,
  and padding accounts for any additional rows. CodeMirror uses the space
  occupied by the controls as a bottom margin during normal edits.
  The close button returns to the previous entry or starts a blank draft.
  Other entries stay available in Recent and continue saving in the background.
  Notes and Tasks both use native contenteditable input. The `task` view opens
  a fixed-height `ItemEditor` in a dialog over the
  task list when the user opens an item. Each view names the parts it prioritizes in `editorProminent`.
  The `note` view prioritizes filing, status, and tags, and the `task` view prioritizes status and dates.
- **Tasks.** `views/tasks/taskLists.ts` groups tasks by workspace status in position
  order. Each group sorts its cards by due date, then modification time. A group's
  add button opens the shared editor with the status set and empty text. Closing an
  empty draft drops it. Text saves through the open-item ring.
  Dragging a card calls `handleSetItemStatus`. A list action sends only the fields it
  changes (`patchStoredItem`). It first saves the item's open, unsaved edits
  (`settleOpenEntryFor`) and registers itself in `directWritesRef`, which
  `flushAllPendingSaves` waits for. List writes to one item run in the order they were
  asked for and use the item as stored when each write runs (`src/lib/listWrites.ts`).
  A write that would change nothing is skipped. When a write lands on an item whose
  open entry was edited meanwhile, the entry keeps those edits and takes only the
  changed fields (`draftAfterListWrite`). The fallback group for unlisted statuses
  has no status to add or move tasks to.
- **Time.** `views/time/timeLayout.ts` decides what the timeline draws: the days of a
  range (a week starts on Monday, a month shows whole weeks), the hours shown, the part
  of each block that falls on a day, and the lanes that put overlapping blocks side by
  side. `TimeView` draws hours, day, and week as one column per day and month as a grid
  of per-day summaries. A block is created and edited in the view's own form, which has
  an Add or Edit button and stores through `handleSaveTimeBlock`. An edit saves any
  open changes to the item first and names the stored version it changes.
  A click on the timeline opens the add form with a half-hour block at the selected
  time. The draft lives in the form until submitted. The form's Delete trashes a block without text
  (`handleDeleteItem`). For a block with text it asks: remove the time and keep the
  note, or delete the note too. Asking for a new item while the view is open, from the
  workspace actions or a category in the sidebar, opens the form for a new block in that category.
  A block that starts in the future is drawn with a dashed outline, read from its
  start; nothing stored marks it.
  The shared editor does not show the time block. Its draft part (`capabilities/time`)
  keeps the block through saves from other views, sends the time fields only for an
  item that has or had a block, and counts as content, so emptying the text of a time
  block does not delete it.
- **Capabilities.** Each thing an item can hold has a module in `src/capabilities/`:
  a draft part (`ItemDraftPart`: its form fields, how a stored item fills them, what a
  save sends, and its list label) and an editor control. `draftParts.ts` composes the
  parts, so the form state, the dirty check, the save request, and list labels pick up
  a new capability from its part. The order of `DRAFT_PARTS` is a stored format:
  browsers keep entry signatures serialized in that order, so add parts at the end.
  `test/item-draft.test.ts` pins it.
- **What a save does.** `entrySaveAction` (`src/views/registry.ts`) answers for one
  entry: `create`, `update`, `delete`, or nothing.
  - A never-saved draft is created when the view it was opened in would start an item
    from it (`canCreate`): Notes and Tasks both need text. A preset status
    or filing alone starts nothing in any view (`isBlankItemDraft`, which
    `isEmptyDraft` also uses).
  - A stored item's edits are always saved, from every view. Removing a task's
    status saves that removal and leaves a note.
  - An item left with no content is deleted, because an item without content is not
    kept. A status or a date is state, not content, so removing the text of a note or
    a task deletes it. The entry stays open as an unsaved draft with the same uid, so typing
    again creates the item anew under that uid. The exit keepalive sends the deletion
    too, an answer that the item is already gone counts as done, and a restored entry
    whose item was deleted this way is dropped. A deletion reads the entry again
    before it is sent; if the user has typed since, it sends that content instead.
  - The editor sends changed fields with `expectedRevision`. Its tab-scoped save journal
    records the IDs of recent requests before dispatch. A stale update can continue if
    the current revision belongs to a known save. An already-satisfied draft needs no
    follow-up write. An unresolved conflict pauses saving for that item. The active
    editor offers a field comparison, adopting the stored version, or applying the
    local edits against the displayed revision.
  - Clearing an unconfirmed create looks up its uid. A recognized revision can be
    deleted against that exact revision. An absent row leaves the tab's pending
    create evidence available for another check on reload or when the tab becomes
    visible.
  - An update answered `404` means the item was deleted somewhere else. What the user
    is writing is kept: the item is created again under the entry's uid.
  - An entry opened from a stored item starts clean (`savedSignature` is set from the
    item), so opening a note sends nothing. A date field that is empty while focused
    is an edit in progress; the date is removed when the field is left empty.
    The save engine and the open-item ring hold no rule about text; they ask this
    function.
- **Changing view.** Each entry records the view it was last opened in (`entry.view`),
  which matters while it is a never-saved draft. The store hands the active entry to
  the view on screen when the user opens or activates it there, or when that view
  always shows the editor. First it asks the engine (`beforeViewClaim`): if the entry
  has a pending save, the entry changes view only once a save of it succeeds
  (`pendingViewClaim`, completed by `finishViewClaim`), so a draft is created by the
  rule of the view it was written in. `openRequestCount` counts opens and activations;
  Tasks shows its editor for the entry of the latest one once it has taken that entry
  over, and returns to the task list when a different entry becomes active without one.

- All database access and embedding logic is in `@lib/db-items`. API routes call `itemsAppService` from `@lib/db-items/services/items-app` — no SQL or Jina calls in this package.
- Use Zustand stores under `src/stores/` for app-wide UI state. Prefer store actions/selectors over passing state and callbacks through multiple component layers.

The sidebar header groups the jot.new button, content-type picker, and workspace
picker on the left, with the sidebar toggle on the right. Recent and Account
actions share the next row. A divider separates them from the picker for
categories, statuses, tags, and search. Above 1024px the sidebar opens by
default as a resizable right column and can be collapsed. From 601px through
1024px it opens as a right drawer from the top-right button. Up to 600px it
opens from the top and the collapsed sheet shows only the header row. The
hamburger inside the drawer and a click on the backdrop close either overlay.
`useSidebarDrawer` keeps the open state when switching between the two overlay
layouts and applies their closed default when entering from desktop. Keep the
media queries in `src/constants/items.ts` aligned with the navigation CSS modules.

## Startup and service worker

The root layout reads Auth.js once and seeds `SessionProvider`, so returning users do not need a client-side session round trip before startup. `useSessionLifecycle` then calls `GET /api/bootstrap`, which authenticates once and loads the session, notes, categories, and tags in parallel. Keep this as the single cold-start data path; separate startup requests add auth and database work and can race one another.

Every note belongs to exactly one active workspace, is filed in at most one category and one subcategory of that category, has multiple tags, and may have one status. Category/subcategory/status/tag ids must come from that same workspace. New notes start unfiled unless an action explicitly specifies a category. The editor add button starts a note in the current filing when filing controls appear in the toolbar. Otherwise, it starts an unfiled item. The button and an empty category trigger show only their icons. The category dropdown includes a display-only `uncategorized` option that clears the category and its subcategory. The subcategory picker lists the chosen category's subcategories and is disabled until a category is selected. The category picker shows children indented under each parent. Choosing a child sets both IDs, choosing a parent files directly in it, and typing a new category name creates a top-level category. `src/lib/itemFiling.ts` holds the shared rules: `existingFiling` keeps only the part of a selection that still exists. The sidebar groups notes with no category under the display-only `uncategorized` label; this is never a category record. All real categories, including the last one, can be deleted. Reserve the normalized category name `uncategorized` through `@lib/db-items/contracts/category-name` in both UI and service writes. Switching workspaces flushes dirty entries before loading the destination; failed saves keep the current workspace active.

`src/lib/itemGroups.ts` builds one sidebar list containing real categories and the
computed `uncategorized` group. A category group lists the notes filed directly in
it and one nested subgroup per subcategory; a note appears once, and the group's
count and sort time cover both. Sort every group by its newest visible note's
`timeModified`, with notes newest first inside it; apply tag filtering before
building groups. Never append `uncategorized` after sorting. Stable group keys
preserve expansion and note actions when saved edits reorder the list. Hide the
computed group when empty, and keep empty real categories after groups with notes.

Category, subcategory, and uncategorized group menus use `ItemGroupActionModal` and the shared
`/api/item-groups` preview/action API. Group actions cover the whole workspace
group, independent of tag/search filters, including non-text items disclosed in
the server preview. Uncategorized rename assigns its current members to a new or
existing category; it never changes future capture defaults. Deleting a category
whose server preview has zero items applies the keep-items action immediately.
For a category with items or for a subcategory, the dialog offers either keeping
the items (unfiled from the group) or permanently deleting them. Category and
subcategory menus also offer Move; `planGroupMove` in `src/lib/itemGroupActions.ts`
lists the destinations and why one would be refused, so the dialog says so before
sending. The editor and sidebar item menus use the shared Workspace picker.
Choosing a destination starts the item move, which settles edits before preview.
Group menus preview the group when opening the destination picker. Workspace moves
block background edits from preparation through application. Submitting a new
name creates the workspace in the move transaction. Apply within-workspace filing changes through
`applyItemGroupResultToCategories` and `refileAfterGroupResult`. A deletion or
workspace move refreshes workspace and vocabulary lists after cleanup. A workspace is
removed only by the delete button beside it in the workspace picker
(`handleRequestDeleteWorkspace`): an empty one is deleted at once, and one with items
first shows them in `DeleteWorkspaceModal`. Deleting the active workspace discards its
open entries and loads the workspace the server chooses.
Opening the dialog pauses autosave/exit PATCHes, settles saved entries before
preview, and excludes unsaved drafts. Apply the committed response to entries and
caches before refreshing; deleted entries must never become detached saves.
An automatic category deletion has a deadline so saves can resume after a stalled
preview, deletion, or workspace refresh. A slow preview can be canceled before the
delete request starts. A conflict or uncertain response requires a fresh preview.
Retry an automatic empty category deletion from the sidebar. Retry a confirmed
action in the dialog.

The local server-data snapshot may paint immediately for a returning user, but a failed refresh must not clear workspace-scoped open-note storage or other draft state. A first visit with no usable snapshot must finish in a visible, retryable error state; startup must never retry automatically in a loop.

A confirmed bootstrap `401` ends the expired Auth.js session on both cached and uncached startup, then uses the normal single visitor-session attempt. Persist open-note drafts before resetting session state; network errors and `5xx` must never trigger logout. Bootstrap must confirm the user still exists before loading workspaces, because workspace loading can insert defaults.

`public/sw.js` caches install icons only. It must never intercept navigation, `/api/*`, or `/_next/*`: HTML and Next.js build output from different deployments are incompatible. Localhost registrations and `notes-pwa-*` caches are removed by `ServiceWorkerRegistration`; `/sw.js` itself is always served with no-cache headers so deployed workers update promptly.

## Note saving lifecycle

Several notes are open at once, in a bounded most-recently-used **ring**. Opening a note adds an entry rather than replacing one, so switching never waits for a save.

- `src/stores/openItems.ts` — pure, React-free reducers over the ring. New entries insert at index 0. Activating an existing entry updates `lastActivatedAt` for eviction and drops an outgoing blank draft only if it has no unsettled work. The open sequence is **insert → activate → evict**, and the order is load-bearing: eviction protects the active entry, so evicting first protects the _outgoing_ note and at a cap of 1 leaves nothing droppable. There is a unit test pinned at `cap === 1`; larger caps hide a wrong order.
- `src/lib/openItemsStorage.ts` — persists a separate ring per `(userId, workspaceId)` and upgrades the `notes-open-notes-v1` and scoped `notes-open-notes-v2` shapes. It is deliberately **not** part of `itemsCache`, which expires after 14 days and contains only replaceable server data. A transient session-restore failure must not wipe either cache; it would remove the offline view and could destroy unsaved text. `reconcileOpenItems` is pure and takes a lookup rather than the note array.
- `src/hooks/useOpenItemsAutosave.ts` — one debounce per dirty entry, re-armed only when that entry's own signature changes so typing in one note cannot starve a background save.

The editor has **no submit control** — notes only ever save in the background. `TextCaptureForm`'s `<form>` exists for grouping and styling; its `onSubmit` only calls `preventDefault()` so Enter in an expanded date field cannot implicitly submit and reload the page. Do not add a save mode that resets the editor after saving: it would recycle the ring slot holding the just-saved note, and throw away anything typed while the request was in flight.

Notes persist through `saveEntry(key, mode)` in `src/lib/saveEngine.ts`, keyed by entry:

- `autosave` — trailing debounce (`ITEM_AUTOSAVE_DEBOUNCE_MS`, 3s). Saves for different entries run concurrently; a second save of the _same_ entry queues behind the first.
- `flush` — awaited save, used where the session, the workspace, or a group is about to change (`handleLogin`, `handleSignup`, `handleLogout`, workspace switch, backup, group actions) via `flushAllPendingSaves()` and `prepareItemGroupAction`. Ordinary note switching does not flush. Both collect entries with `collectSessionFlushEntries`, which waits only for entries that have a save to send. An untouched slot, or a draft its view would not start an item from (in Notes, one holding only tags, a date, or a status), sends nothing and never blocks the change. An entry with a save to send still blocks when that save fails, so nothing the user wrote is lost.
- `detached` — an entry that left the ring by eviction, explicit close, or a lowered cap while dirty, reconciling, conflicted, or waiting on an in-flight toolbar taxonomy create. Its close-time snapshot moves to `detachedSaves` so the request still lands; closing a note is never discarding it. The detached record keeps the version and signature the user edited. A detached save waits for an in-flight write, even when undo has made the current form match the last acknowledgment. `forgetDetachedSave` releases a record once its captured text is stored and no pending taxonomy work remains; `detachedTaxonomy.ts` releases taxonomy-only placeholders once their callback finishes without producing a saveable write, and `stateWithDetachedSaves` omits taxonomy-only placeholders from persisted reload snapshots so clean closed notes do not reappear after reload. Reopening an item whose unsaved text or pending taxonomy left the ring finds that record by item id (`openItemWithDetachedSave` in `src/lib/saveEngine.ts`), restores its draft, conflict status, and pending taxonomy count, and drops the detached record.

`pagehide`/`visibilitychange` write the persistence snapshot **first**, while entries are still dirty and including anything in `detachedSaves`. That snapshot is the durable recovery if keepalive bodies are dropped (browsers share a bounded in-flight quota). Keepalive then sends every pending entry: a POST for a never-saved draft, a PATCH for a stored note, and a DELETE for a stored note that was emptied. PATCH and DELETE carry the version the draft edited. A stored draft without a base version waits for foreground reconciliation. `visibilitychange` then `pagehide` share a sent-keys set so the same request is not fired twice.

**A create is safe to repeat.** Every entry has a `uid` (`src/lib/publicUid.ts`): its item's, or for a draft the one its create will carry (`newItemRequestBody`). The server stores one item per uid, so a create sent again, after a lost answer or by a reload replaying the draft from its snapshot, finds the item the first one stored and answers `200` instead of `201`. On a `200`, matching content acknowledges the draft. If its current save ID belongs to this draft, the client sends the newer draft with a version-checked PATCH. Other content opens the conflict notice. The address bar names the open item by uid (`?item=`); an `?id=` address also opens its item and is rewritten. A link may name an item in a workspace other than the one last open: startup and history navigation resolve the item through authenticated bootstrap before restoring its workspace ring. The item address contains only its UID and any unrelated URL parameters. An unavailable item keeps its address and offers a return to the workspace. The editor's document is named by the entry's uid, because every workspace's ring starts its drafts at the same key.

**Invariant worth protecting:** a form change the _user_ did not make must never leave an entry dirty. Reconciliation and category/tag repair recompute `savedSignature` alongside the form — otherwise autosave immediately pushes the change back to the server.

**Async handlers must capture the entry key before awaiting.** `handleCreateTag`, `handleCreateCategory`, and `handleCreateStatus` take a `targetKey`; without it a taxonomy value created in one note lands in whichever note is active when the response returns.

## Store selectors

Selectors passed to `useItemsAppStore` or `useWorkspaceStore` must return an existing reference or a primitive. One that builds a new object or array each call hands `useSyncExternalStore` a fresh snapshot on every render and hangs the app in an infinite loop. Derive that kind of value with `useMemo` in the component instead.

## User preferences

`notesApp.*` in `user_v1.preferences` (JSONB). Adding a key means editing `TextClientPreferences` in `lib/db-items/contracts/items-app.ts` and regenerating `generated/contracts/items-app.json` with `pnpm --filter @lib/db-items app:contract:generate` — `app:contract:check` gates both `check-types` and `build`. No migration is needed.

Writes go through a 500ms debounced `PATCH /api/session`. Its response must also call `updateItemsCacheUser`, and the background session refresh only keeps the in-memory copy when there is genuinely an unsaved edit — otherwise a changed preference takes two reloads to appear, because the next launch paints from the cached snapshot.

## Anonymous → permanent account (claim or merge, single load path)

Anonymous visitors are real `user_v1` rows (`is_anonymous = true`). Two ways they become permanent, both credentials-based (there is no OAuth login):

Anonymous users see a sign-in / create-account toggle in the sidebar account popup
(`WorkspaceActions.tsx`). Mode-switch buttons use `type="button"` so they never
submit the form; the popup closes only after a successful login or signup.

- **Create account (common path, claim-in-place):** `handleSignup` flushes pending saves, POSTs `/api/anon-session/claim` (which sets username/email/hashed password and flips `is_anonymous` on the _same_ row), then re-runs `signIn("credentials")` for the same user id so the JWT's `isAnonymous` flips. No data moves between users, no merge token exists in this path.
- **Sign in to an existing account (merge path):** to keep this race-free there is exactly **one** writer of post-login session data: the `restoreSession` effect in `useSessionLifecycle.ts`. `handleLogin` only flushes, captures a signed merge token while still anonymous (stashed in `sessionStorage` under `notes-pending-merge-token`), and calls `signIn`. The flush skips entries Notes does not save, so an untouched slot or a draft with only metadata never blocks sign-in. A draft with text is flushed, and it blocks the session change if its save fails. When `restoreSession` next runs for a real (non-anonymous) session and finds a pending token, it POSTs `/api/anon-session/merge`, then loads the account's data once (skipping the stale cache paint). The login handlers must not load data or run the merge themselves — a second loader can overwrite the merged data with a stale copy.

Merge failure handling (no silent loss): if merge-token capture fails in `handleLogin` while the visitor has notes, the sign-in is aborted with an error so the user retries while still anonymous. If the merge POST itself fails transiently (network/5xx), `restoreSession` re-stashes the token so a page reload retries within the token's 10-minute TTL; a 4xx is permanent (token/anon row invalid) and only shows a warning. Server-side, the merge also carries the visitor's explicitly-set preferences into the real account (per-property, anon wins) — see `lib/db-items`.

`itemSaveStatus` in `itemsAppStore` (`idle | unsaved | saving | saved | error`) drives the floating save indicator in `TextCaptureForm.tsx`. The save routine owns the status while a request is in flight; otherwise an effect derives it from the draft signature. After a failed save the status stays `error` until the draft changes or a save succeeds.

- UI uses **Gravity UI** (`@gravity-ui/uikit`) and **Mantine** (`@mantine/core`). No Tailwind. See the Gravity UI agent skills in `.cursor/skills/`, and the "UI" section below for when to use which.
- `src/components/ui/FilterablePicker.tsx` is the standard content type, workspace, category, subcategory, status, and tag selector. It owns the value-and-icon trigger, popup, optional create input, and selection behavior. `ItemOptionsPanel` serves both the editor and each sidebar row. It offers workspace, category, subcategory, status, tags, Due, Remind, and Delete. Sidebar changes target the row without activating an editor. In the `note` view, the toolbar shows category and status. Subcategory and tags appear when selected. The same picker props serve both places. Do not replace these with native selects or prompt dialogs.
- Routes are wired through `app/api/_lib/items-app-route-handlers.ts` which maps service calls to HTTP responses. Every data route there goes through `route()`: it resolves the user, answers with `Cache-Control: no-store`, and turns a thrown error into `{ error, code }` (`errorResponse`, with the `ErrorCode` values of `@lib/db-items/contracts/items-app`). A server fault answers `500 internal` and is logged. After a create, update, trash restore, or journal combine, the handler embeds the item once the response is sent (`after()`), so a save never waits on Jina. The client calls these routes with plain `fetch`.
- Backup routes use `_lib/backup-route-handlers.ts`. Before transfers, flush notes
  and pending preference writes. Restore is additive: refresh bootstrap/cache
  without resetting open-note drafts. Keep the restore modal outside the account
  Popup so outside-click handling cannot unmount the portaled modal.
- **API auth**: every data route derives the acting user server-side — from the NextAuth session cookie (web) or an `Authorization: Bearer <token>` header (tokens issued by `POST /api/auth/token`). Client-supplied `userId` values are ignored; unauthenticated requests get `401`. Route files pass `resolveSessionUserId` from `_lib/authenticated-user.ts` into the handler factories; tests omit it and authenticate with bearer tokens against the fake service.
- This package consumes item contracts; `@lib/db-items` owns migrations.
  The `note` view lists items of the `note` kind and starts a note only from text (its
  `canCreate` in `src/views/registry.ts`). That rule belongs to this view: the item
  service accepts an item holding any content, as the item model defines it
  (`docs/db/item-model.md`). Sessions write the user id as `itemsUserId`;
  `readItemsUserId` (`src/lib/sessionIdentity.ts`) also reads `notesUserId` from a
  cookie that names it that way. See `docs/db/item-core.md`.

## Embedding debug page

`/embeddings` (`app/embeddings/page.tsx`) — calls `POST /api/embeddings/debug`.

- Select **Search task** (default: `retrieval.query`) and **Passage task** (default: `retrieval.passage`) to control the Jina `task` parameter sent for each embedding call.
- These defaults match what the production app uses. Select `(none)` to omit `task` entirely and observe baseline behavior.
- The debug route is standalone — it does not use `itemsAppService` or write to the DB. Search score is cosine similarity between the query embedding and the note description embedding.

## Environment variables

| Variable       | Purpose                                                           |
| -------------- | ----------------------------------------------------------------- |
| `DB_ITEMS_URL` | PostgreSQL connection string (`DB_NOTES_URL` is read when unset)  |
| `JINA_API_KEY` | Jina AI key for semantic search and embeddings; saving needs none |

## Password recovery

**Forgot password?** in the sign-in menu accepts the same identifier as sign-in.
Set the server-side Twilio variables from `.env.example`. Use the same
`TWILIO_TO_NUMBER` configured for Paul's contact form. Notes issues a public
request reference and texts the corresponding code to that configured number
for eligible requests. It allows one text per account per five minutes and a
maximum of five per 15 minutes and 20 per day per database.

Before sharing a code, verify the person's ownership through a channel you
already trust and match their request reference to the text. Anyone can submit
a request or a contact form. If ownership cannot be verified, withhold the code.
Codes expire after 30 minutes and a successful reset revokes existing web
sessions and API tokens for the account.

## Build and dev

```bash
pnpm --filter notes-next dev          # http://localhost:4100
pnpm --filter notes-next build
pnpm --filter notes-next check-types
pnpm --filter notes-next verify
```

## Build config notes

- This app uses `next.config.mjs`, not `next.config.ts`.
- On Next.js 16, production builds run with Turbopack by default, so keep the `turbopack.resolveAlias` config aligned with any browser-only webpack fallbacks such as the `fs` stub.

## Testing

```bash
pnpm --filter notes-next test
```

### Verify at a layer the UI cannot fake

This app keeps notes in memory and mirrors them to `localStorage`, so the
sidebar, the recent list, and even a page reload will faithfully show a note
that was never stored on the server. Confirming a note "is there" in the
browser proves nothing about persistence.

So when testing anything that claims to save:

- **Clear `localStorage` and reload.** Whatever comes back came from the server.
- **Check the database**, not the screen:
  `PGPASSWORD=… psql -h localhost -U postgres -d notes_dev -tAc "SELECT id, left(description,40) FROM public.workspace_item_v1 ORDER BY id DESC LIMIT 10;"`
- **Watch the network tab** for the request and its status. Silence is the
  failure mode to look for — a save that never fires looks identical to one
  that succeeded.
- Prefer an assertion the feature under test cannot satisfy on its own. A save
  path should be checked against Postgres; a cache should be checked with the
  cache cleared.

### When adding automated tests

- Pure logic goes in a module with no React or DOM import so it can be tested
  by the node runner (`src/stores/openItems.ts` is the pattern). There is no
  DOM or React testing setup here and none should be added casually.
- Anything touching persistence belongs in `lib/db-items`' DB-backed suite,
  which runs against `DB_ITEMS_TEST_URL` only.
- **Check that a new test fails without its fix.** A test can pass either way: the
  ring test is pinned at `cap === 1` because every larger cap passes with the wrong
  eviction order.
- Never weaken or delete a failing test to get a green run — no `test.skip`,
  no `.only`, no downgrading an assertion, no fixed timeouts to paper over a
  race. If a test fails, either the code is wrong or the test's intent changed
  and that change needs saying out loud.

## Release rules

- Notes DB migration commands belong in `lib/db-items/package.json`, with root-level wrappers in the repo `package.json`.
- For Notes production changes, the normal order is: repo verify, then Railway deploy; Railway applies pending Notes migrations before activating the release.
- The root `.railway/railway.ts` runs `pnpm --filter @lib/db-items db:migrate` as a pre-deploy command. A migration failure blocks the new release, and `/api/health` returns `DATABASE_SCHEMA_OUTDATED` until the required workspace tables exist. Keep this protection aligned with schema changes rather than allowing code and database deployments to drift.
- Use `db:verify` deliberately; it is not read-only and is mainly for branch validation and controlled contract checks.

## UI

This web app uses 2 libraries. Whenever developing anything, feel free to use components and utilities from either library, whichever is most appropriate.

- Mantine (@mantine/core) mantine.dev/core
- Gravity (@gravity-ui/uikit) gravity-ui.com/components/uikit

Style: prefer clean and minimal styles. Less padding and margin, no unnecessary borders or embelishments. Try to fill the available width and height of the screen.
