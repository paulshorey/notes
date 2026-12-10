import { getDb } from "../../lib/db/postgres"
import {
  ensureStatusIdForWorkspace,
  replaceItemTagsForItem,
  resolveItemFiling,
  rethrowFilingRace,
  selectItemById,
  toNullableText,
} from "./shared"
import { PUBLIC_UID_TAKEN_ERROR } from "../../contracts/public-uid"
import type { ItemEmbeddingWriteInput, ItemInput } from "./types"
import { InvalidRequestError } from "../../contracts/request-error"

const NO_EMBEDDING: ItemEmbeddingWriteInput = { descriptionEmbedding: null, embeddingModel: null }

export const createItemForUser = async (
  userId: number,
  item: ItemInput,
  embeddings: ItemEmbeddingWriteInput = NO_EMBEDDING,
) => (await createOrFindItemForUser(userId, item, embeddings)).item

/**
 * Create the item, or find the one an earlier create with the same uid stored.
 * `created` says which happened, so a caller can tell that what it sent was not
 * written and send it again as an update. A new item is stored without an embedding
 * unless one is given; the item service writes it afterwards.
 */
export const createOrFindItemForUser = async (
  userId: number,
  item: ItemInput,
  embeddings: ItemEmbeddingWriteInput = NO_EMBEDDING,
  saveId?: string,
) => {
  const client = await getDb().connect()
  try {
    await client.query("BEGIN")
    const owned = await client.query(
      `SELECT 1 FROM public.user_workspace_v1 WHERE id=$1 AND user_id=$2`,
      [item.workspaceId, userId],
    )
    if (owned.rowCount !== 1)
      throw new InvalidRequestError("Workspace was not found for this user.")
    await ensureStatusIdForWorkspace(client, item.workspaceId, item.statusId)
    const filing = await resolveItemFiling(
      client,
      item.workspaceId,
      item.categoryId,
      item.subcategoryId,
    )
    // A uid the client chose makes the create repeatable: if a row already has it,
    // nothing is written and that row is the answer.
    const { rows } = await client.query<{ id: number }>(
      `INSERT INTO public.workspace_item_v1
       (workspace_id,category_id,subcategory_id,status_id,description,time_due,time_remind,
        description_embedding,embedding_model,embedding_updated_at,uid,
        time_start,time_end,entry_date,last_save_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::vector,$9,$10,COALESCE($11::uuid,gen_random_uuid()),
        $12,$13,$14,$15)
       ON CONFLICT (uid) DO NOTHING RETURNING id`,
      [
        item.workspaceId,
        filing.categoryId,
        filing.subcategoryId,
        item.statusId,
        toNullableText(item.description),
        item.timeDue,
        item.timeRemind,
        embeddings.descriptionEmbedding,
        embeddings.embeddingModel,
        embeddings.embeddingModel ? new Date().toISOString() : null,
        item.uid ?? null,
        item.timeStart ?? null,
        item.timeEnd ?? null,
        item.entryDate ?? null,
        saveId ?? null,
      ],
    )
    const inserted = rows[0]?.id
    if (inserted === undefined) {
      // The same create arrived before. Answer with what it stored, as stored: the
      // caller sends its later edits as updates. A uid held by an item of another
      // workspace or user is not this caller's to learn anything about.
      const existing = await client.query<{ id: number }>(
        `SELECT n.id FROM public.workspace_item_v1 n
         WHERE n.uid=$1::uuid AND n.workspace_id=$2`,
        [item.uid, item.workspaceId],
      )
      const existingId = existing.rows[0]?.id
      if (existingId === undefined) throw new InvalidRequestError(PUBLIC_UID_TAKEN_ERROR)
      const stored = await selectItemById(client, existingId, userId)
      if (!stored) throw new InvalidRequestError(PUBLIC_UID_TAKEN_ERROR)
      await client.query("COMMIT")
      return { item: stored, created: false }
    }
    const itemId = inserted
    await replaceItemTagsForItem(client, itemId, item.workspaceId, item.tagIds)
    const created = await selectItemById(client, itemId, userId)
    if (!created) throw new Error("Failed to load created item.")
    await client.query("COMMIT")
    return { item: created, created: true }
  } catch (error) {
    await client.query("ROLLBACK")
    return rethrowFilingRace(error)
  } finally {
    client.release()
  }
}
