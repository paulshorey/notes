/**
 * Items the user deleted from this client.
 *
 * - `deletedByUser` tracks in-flight and completed deletions so an update answered
 *   404 does not recreate the note while or after the user is deleting it.
 * - `confirmedDeletedByUser` tracks deletions acknowledged by the server so a
 *   delayed 200/409 save response or overlapping cleanup refresh cannot put a
 *   trashed row back into workspace state or cache, while still letting saves
 *   settle normally if an in-flight delete is rejected.
 */
const deletedByUser = new Set<number>()
const confirmedDeletedByUser = new Set<number>()

export const markItemDeletedByUser = (itemId: number) => void deletedByUser.add(itemId)
export const markItemDeletionConfirmed = (itemId: number) => {
  deletedByUser.add(itemId)
  confirmedDeletedByUser.add(itemId)
}
export const unmarkItemDeletedByUser = (itemId: number) => {
  deletedByUser.delete(itemId)
  confirmedDeletedByUser.delete(itemId)
}
export const wasItemDeletedByUser = (itemId: number) => deletedByUser.has(itemId)
export const wasItemDeletionConfirmed = (itemId: number) => confirmedDeletedByUser.has(itemId)
