export interface TokenLoginRequest {
  identifier: string
  password: string
}

export interface TextClientPreferences {
  markdownEditorMode?: string
  resultsColumnWidth?: number
  pasteUrlAsMarkdown?: boolean
  /** How many notes stay open at once in the web editor. */
  maxOpenNotes?: number
  /** Last workspace used by the web app. The server always re-authorizes it. */
  currentWorkspaceId?: number
  /** Kinds the user chose to leave out of the notes view, which otherwise lists them. */
  notesViewHiddenKinds?: string[]
}

export interface UserPreferences {
  notesApp?: TextClientPreferences
}

export interface UserSummary {
  id: number
  username: string
  email: string | null
  phone: string | null
  preferences: UserPreferences
}

/** `itemCount` and `lastUsedAt` cover every item filed in the category, in a subcategory or not. */
export interface CategoryRecord {
  id: number
  workspaceId: number
  label: string
  itemCount: number
  lastUsedAt: string | null
  subcategories: SubcategoryRecord[]
}

export interface SubcategoryRecord {
  id: number
  categoryId: number
  label: string
  itemCount: number
  lastUsedAt: string | null
}

export interface TagRecord {
  id: number
  workspaceId: number
  label: string
  itemCount: number
  lastUsedAt: string | null
}

export interface WorkspaceRecord {
  id: number
  /** Permanent public identity; see contracts/public-uid.ts. */
  uid: string
  userId: number
  label: string
  itemCount: number
}

export interface StatusRecord {
  id: number
  workspaceId: number
  label: string
  position: number
  itemCount: number
  lastUsedAt: string | null
}

export interface CategoryRef {
  id: number
  label: string
}

export interface TagRef {
  id: number
  label: string
}

/** An item is filed in at most one category and one subcategory of that category. */
export interface ItemRecord {
  id: number
  /** Permanent public identity; see contracts/public-uid.ts. */
  uid: string
  workspaceId: number
  category: CategoryRef | null
  subcategory: CategoryRef | null
  status: CategoryRef | null
  tags: TagRef[]
  description: string | null
  /** A time block's start and end. Both are set, or both are null. */
  timeStart: string | null
  timeEnd: string | null
  /** The calendar day of a journal entry, as `YYYY-MM-DD`. Null for any other item. */
  entryDate: string | null
  timeDue: string | null
  timeRemind: string | null
  revision: number
  lastSaveId: string | null
  timeCreated: string
  timeModified: string
}

/**
 * A deleted item waiting in the trash. It is no longer an item: it has no item id or
 * uid to act on, only the trash entry's own `id`, and its workspace and vocabulary are
 * kept by label.
 */
export interface TrashedItemRecord {
  id: number
  workspaceLabel: string
  timeDeleted: string
  description: string | null
  category: string | null
  subcategory: string | null
  status: string | null
  tags: string[]
  timeStart: string | null
  timeEnd: string | null
  entryDate: string | null
  timeDue: string | null
  timeRemind: string | null
}

export interface SemanticSearchResult {
  item: ItemRecord
  similarity: number
}

/** A new item. It must hold content: text, a time block, or a journal day. */
export interface ItemInput {
  /**
   * The uid the new item takes. A create repeated with the same uid returns the item
   * the first one stored.
   */
  uid?: string | null
  workspaceId: number
  categoryId: number | null
  subcategoryId: number | null
  statusId: number | null
  tagIds: number[]
  description: string | null
  /** The time block. Given only one of the two, the other takes the same instant. */
  timeStart?: string | null
  timeEnd?: string | null
  /** The journal day, as `YYYY-MM-DD`. A workspace has one entry per day. */
  entryDate?: string | null
  timeDue: string | null
  timeRemind: string | null
}

/**
 * A change to a stored item. A field that is absent is left as stored, and `null`
 * clears it (`tagIds: []` removes every tag). The result must still hold content, and
 * each state it holds must have what it requires; see `contracts/item-model.ts`.
 */
export interface ItemPatch {
  /** When given, it must be the workspace the item is in. An update never moves an item. */
  workspaceId?: number
  categoryId?: number | null
  subcategoryId?: number | null
  statusId?: number | null
  tagIds?: number[]
  description?: string | null
  /** Given only one of the two, the other takes the same instant. */
  timeStart?: string | null
  timeEnd?: string | null
  entryDate?: string | null
  timeDue?: string | null
  timeRemind?: string | null
}

export interface SessionRequest {
  userId: number
}

export interface UpdateUserPreferencesRequest {
  userId: number
  preferences: UserPreferences
}

export interface ItemsRequest {
  userId: number
  workspaceId: number
}

export interface TagsRequest {
  userId: number
  workspaceId: number
}

export interface CategoriesRequest {
  userId: number
  workspaceId: number
}

export interface StatusesRequest {
  userId: number
  workspaceId: number
}
export interface WorkspacesRequest {
  userId: number
}

/** With `categoryId`, creates a subcategory of that category instead of a category. */
export interface CreateCategoryRequest {
  userId: number
  workspaceId: number
  label: string
  categoryId?: number
}

export interface UpdateCategoryRequest {
  userId: number
  workspaceId: number
  categoryId: number
  label: string
}

export interface DeleteCategoryRequest {
  userId: number
  workspaceId: number
  categoryId: number
}

export interface CreateTagRequest {
  userId: number
  workspaceId: number
  label: string
}

export interface UpdateTagRequest {
  userId: number
  workspaceId: number
  tagId: number
  label: string
}

export interface DeleteTagRequest {
  userId: number
  workspaceId: number
  tagId: number
}

export interface CreateItemRequest {
  saveId?: string
  userId: number
  item: ItemInput
}

export interface UpdateItemRequest {
  saveId?: string
  userId: number
  itemId: number
  item: ItemPatch
  /**
   * The `timeModified` of the item as the caller last saw it. When the stored item has
   * changed since, the update is refused with `409` and an `ItemConflictResponse`.
   * The revision precondition is also checked when supplied.
   */
  expectedRevision?: number
  expectedTimeModified?: string
}

/** The body of a `409` for a write that named a stale `expectedTimeModified`. */
export interface ItemConflictResponse {
  error: string
  code: ErrorCode
  /** The item as it is stored now. */
  item: ItemRecord
}

export interface DeleteItemRequest {
  userId: number
  itemId: number
  workspaceId?: number
  /** Refuse deletion if the item changed since this version. */
  expectedRevision?: number
  expectedTimeModified?: string
}

export interface TrashRequest {
  userId: number
  /** The `nextCursor` of the previous page. */
  before?: string
}

export interface ItemEmbeddingRequest {
  userId: number
  itemId: number
}

export interface RestoreTrashedItemRequest {
  userId: number
  trashId: number
  /**
   * For a trashed journal entry whose day has another entry now: add its text and tags
   * to that entry. Without it such a restore is refused with `409` and the entry stays
   * in the trash.
   */
  combineJournalDay?: boolean
}

/** Move an item's text into the journal entry that `entryDate` already has. */
export interface CombineJournalDayRequest {
  userId: number
  itemId: number
  entryDate: string
}

export interface CombineJournalDayResponse {
  /** The day's entry, now holding the text. */
  item: ItemRecord
  /**
   * The item the text came from, emptied of it. Null when the text was all it held: it
   * could not be kept and is in the trash.
   */
  source: ItemRecord | null
}

/** Without a `trashId`, the user's whole trash is emptied. */
export interface PurgeTrashRequest {
  userId: number
  trashId?: number
}

export interface SearchRequest {
  userId: number
  workspaceId: number
  query: string
  limit: number
}

export interface EmbeddingMaintenanceRequest {
  userId: number
  mode: string
  limit: number
}

export interface SessionResponse {
  user: UserSummary
}

export interface TokenLoginResponse {
  token: string
  user: UserSummary
}

export interface TokenRevokeResponse {
  ok: true
}

export interface ItemsResponse {
  items: ItemRecord[]
}

export interface WorkspacesResponse {
  workspaces: WorkspaceRecord[]
}
export interface WorkspaceResponse {
  workspace: WorkspaceRecord
}
export interface StatusesResponse {
  statuses: StatusRecord[]
}
export interface StatusResponse {
  status: StatusRecord
}

export interface CreateWorkspaceRequest {
  userId: number
  label: string
}
export interface UpdateWorkspaceRequest {
  userId: number
  workspaceId: number
  label: string
}
export interface DeleteWorkspaceRequest {
  userId: number
  workspaceId: number
  /** Always `"delete-workspace"`. */
  confirmation: string
  /**
   * The number of items the caller reviewed. When the workspace holds a different
   * number, the deletion is refused with `409` and nothing is deleted.
   */
  expectedItemCount?: number
}
export interface CreateStatusRequest {
  userId: number
  workspaceId: number
  label: string
}
export interface UpdateStatusRequest {
  userId: number
  workspaceId: number
  statusId: number
  label: string
  position?: number
}
export interface DeleteStatusRequest {
  userId: number
  workspaceId: number
  statusId: number
}

export interface BootstrapResponse {
  user: UserSummary
  workspaces: WorkspaceRecord[]
  activeWorkspaceId: number
  items: ItemRecord[]
  categories: CategoryRecord[]
  statuses: StatusRecord[]
  tags: TagRecord[]
}

export interface TagsResponse {
  tags: TagRecord[]
}

export interface CategoriesResponse {
  categories: CategoryRecord[]
}

/** `category` is the category itself or, for a subcategory, its refreshed parent. */
export interface CreateCategoryResponse {
  category: CategoryRecord
  subcategory?: SubcategoryRecord
}

export interface UpdateCategoryResponse {
  category: CategoryRecord
}

export interface DeleteCategoryResponse {
  ok: true
}

export interface CreateTagResponse {
  tag: TagRecord
}

export interface UpdateTagResponse {
  tag: TagRecord
}

export interface DeleteTagResponse {
  ok: true
  deletedLinks: number
}

export interface ItemResponse {
  item: ItemRecord
}

export interface CreateItemResponse {
  item: ItemRecord
  /**
   * False when the create named the uid of an item that already existed, so nothing
   * was written and `item` is that item as stored. The route answers 200 then, and 201
   * for a new item.
   */
  created?: boolean
}

export interface SearchResponse {
  results: SemanticSearchResult[]
}

export interface EmbeddingMaintenanceResponse {
  mode: string
  processed: number
  updated: number
  categoriesUpdated: number
  tagsUpdated: number
  hasMore: boolean
}

export interface DeleteResponse {
  ok: true
}

export interface TrashResponse {
  /** One page, newest first. */
  items: TrashedItemRecord[]
  /** True when older entries remain. */
  hasMore: boolean
  /** Pass as `before` for the next page. Null on the last page. */
  nextCursor: string | null
  /** Days a deleted item stays in the trash before it is removed for good. */
  retentionDays: number
}

export interface PurgeTrashResponse {
  ok: true
  purged: number
}

/** Why a request failed, for a program. `error` is the sentence for a person. */
export type ErrorCode =
  | "invalid_request"
  | "unauthenticated"
  | "not_found"
  | "conflict"
  | "item_changed"
  | "journal_day_taken"
  | "content_required"
  | "requirement_missing"
  | "search_unavailable"
  | "unavailable"
  | "internal"

export interface ErrorResponse {
  error: string
  code: ErrorCode
}

/** Portable user data; credentials and generated search vectors are excluded. */
export interface UserBackup {
  format: string
  version: number
  exportedAt: string
  preferences: UserPreferences
  activeWorkspaceLabel: string | null
  workspaces: BackupWorkspace[]
}

export interface BackupVocabulary {
  label: string
  timeCreated: string
  timeModified: string
}

export interface BackupStatus {
  label: string
  position: number
  timeCreated: string
  timeModified: string
}

export interface BackupCategory {
  label: string
  timeCreated: string
  timeModified: string
  subcategories: BackupVocabulary[]
}

export interface BackupWorkspace {
  /** Absent in files written before workspaces had a uid. */
  uid?: string | null
  label: string
  timeCreated: string
  timeModified: string
  categories: BackupCategory[]
  statuses: BackupStatus[]
  tags: BackupVocabulary[]
  items: BackupItem[]
}

export interface BackupItem {
  /** Absent in files written before items had a uid. */
  uid?: string | null
  description: string | null
  category: string | null
  subcategory: string | null
  status: string | null
  tags: string[]
  /** Absent in files written before items had time blocks. */
  timeStart?: string | null
  timeEnd?: string | null
  /** Absent in files written before items had journal days. */
  entryDate?: string | null
  timeDue: string | null
  timeRemind: string | null
  timeCreated: string
  timeModified: string
}

export interface RestoreBackupRequest {
  userId: number
  backup: UserBackup
}

export interface RestoreBackupResponse {
  itemsImported: number
  itemsSkipped: number
}
