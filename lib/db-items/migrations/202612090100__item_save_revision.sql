ALTER TABLE public.workspace_item_v1
  ADD COLUMN revision integer NOT NULL DEFAULT 1,
  ADD COLUMN last_save_id uuid;

CREATE FUNCTION public.advance_item_revision_v1() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.revision := OLD.revision + 1;
  IF NEW.last_save_id IS NOT DISTINCT FROM OLD.last_save_id THEN
    NEW.last_save_id := NULL;
  END IF;
  RETURN NEW;
END;
$$;

-- Tag-only PATCHes touch the item row. Embedding maintenance writes only derived columns.
CREATE TRIGGER workspace_item_v1_advance_revision
BEFORE UPDATE OF workspace_id,category_id,subcategory_id,status_id,description,time_start,
  time_end,entry_date,time_due,time_remind,last_save_id ON public.workspace_item_v1
FOR EACH ROW EXECUTE FUNCTION public.advance_item_revision_v1();

-- The foreign key removes the links when a tag is deleted, without updating its items.
CREATE FUNCTION public.touch_tagged_items_v1() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE public.workspace_item_v1 SET last_save_id=NULL WHERE EXISTS
    (SELECT 1 FROM public.user_workspace_v1 WHERE id=OLD.workspace_id) AND id IN
    (SELECT item_id FROM public.item_tag_link_v1 WHERE tag_id=OLD.id);
  RETURN OLD;
END;
$$;

CREATE TRIGGER workspace_tag_v1_touch_items BEFORE DELETE ON public.workspace_tag_v1
FOR EACH ROW EXECUTE FUNCTION public.touch_tagged_items_v1();
