-- CreateTable
CREATE TABLE "highlight" (
    "id" TEXT NOT NULL,
    "owner_id" TEXT NOT NULL,
    "created_by_id" TEXT,
    "note" TEXT,
    "color" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "highlight_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "highlight_anchor" (
    "id" TEXT NOT NULL,
    "highlight_id" TEXT NOT NULL,
    "doc_id" TEXT,
    "post_id" TEXT,
    "file_id" TEXT,
    "file_version_id" TEXT,
    "target_annotation_id" TEXT,
    "target_comment_id" TEXT,
    "selector_kind" "selector_kind",
    "anchor_from" INTEGER,
    "anchor_to" INTEGER,
    "quoted_text" TEXT NOT NULL DEFAULT '',
    "selector" JSONB,
    "ydoc_update_id" BIGINT,
    "anchored_event_id" TEXT,

    CONSTRAINT "highlight_anchor_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "highlight_owner_id_idx" ON "highlight"("owner_id");

-- CreateIndex
CREATE UNIQUE INDEX "highlight_anchor_highlight_id_key" ON "highlight_anchor"("highlight_id");

-- CreateIndex
CREATE INDEX "highlight_anchor_doc_id_idx" ON "highlight_anchor"("doc_id");

-- CreateIndex
CREATE INDEX "highlight_anchor_post_id_idx" ON "highlight_anchor"("post_id");

-- CreateIndex
CREATE INDEX "highlight_anchor_file_id_idx" ON "highlight_anchor"("file_id");

-- CreateIndex
CREATE INDEX "highlight_anchor_file_version_id_idx" ON "highlight_anchor"("file_version_id");

-- CreateIndex
CREATE INDEX "highlight_anchor_target_annotation_id_idx" ON "highlight_anchor"("target_annotation_id");

-- CreateIndex
CREATE INDEX "highlight_anchor_target_comment_id_idx" ON "highlight_anchor"("target_comment_id");

-- AddForeignKey
ALTER TABLE "highlight" ADD CONSTRAINT "highlight_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "highlight" ADD CONSTRAINT "highlight_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "highlight_anchor" ADD CONSTRAINT "highlight_anchor_highlight_id_fkey" FOREIGN KEY ("highlight_id") REFERENCES "highlight"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "highlight_anchor" ADD CONSTRAINT "highlight_anchor_doc_id_fkey" FOREIGN KEY ("doc_id") REFERENCES "doc"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "highlight_anchor" ADD CONSTRAINT "highlight_anchor_post_id_fkey" FOREIGN KEY ("post_id") REFERENCES "post"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "highlight_anchor" ADD CONSTRAINT "highlight_anchor_file_id_fkey" FOREIGN KEY ("file_id") REFERENCES "file"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "highlight_anchor" ADD CONSTRAINT "highlight_anchor_file_version_id_file_id_fkey" FOREIGN KEY ("file_version_id", "file_id") REFERENCES "file_version"("id", "file_id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "highlight_anchor" ADD CONSTRAINT "highlight_anchor_target_annotation_id_fkey" FOREIGN KEY ("target_annotation_id") REFERENCES "annotation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "highlight_anchor" ADD CONSTRAINT "highlight_anchor_target_comment_id_fkey" FOREIGN KEY ("target_comment_id") REFERENCES "comment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "highlight_anchor" ADD CONSTRAINT "highlight_anchor_anchored_event_id_fkey" FOREIGN KEY ("anchored_event_id") REFERENCES "post_publication_event"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Hand-written below this line (the add_tags convention: appended to the
-- --create-only SQL before first apply; Prisma has no CHECK DSL).
-- docs/HIGHLIGHTS.md, "Schema".

-- The §20a object arc: exactly one target FK non-null, as on every anchor table.
ALTER TABLE "highlight_anchor"
  ADD CONSTRAINT "highlight_anchor_one_target_check"
  CHECK (num_nonnulls("doc_id", "post_id", "file_id", "target_annotation_id", "target_comment_id") = 1);

-- The part columns are all-or-nothing, as on the other anchor tables.
ALTER TABLE "highlight_anchor"
  ADD CONSTRAINT "highlight_anchor_selector_columns_check"
  CHECK (("selector_kind" IS NULL)
    = ("anchor_from" IS NULL AND "anchor_to" IS NULL AND "selector" IS NULL));

-- A highlight is a passage, never a whole object: a row with no selector
-- would paint nothing anywhere.
ALTER TABLE "highlight_anchor"
  ADD CONSTRAINT "highlight_anchor_has_passage_check"
  CHECK ("selector_kind" IS NOT NULL);

-- A doc passage's offsets mean something only at the version they were
-- measured at (docs/COLLAB.md §2b), so a DOC_RANGE row carries its stamp.
ALTER TABLE "highlight_anchor"
  ADD CONSTRAINT "highlight_anchor_doc_range_stamp_check"
  CHECK ("selector_kind" IS DISTINCT FROM 'DOC_RANGE'::"selector_kind" OR "ydoc_update_id" IS NOT NULL);

-- docs/PDF.md §13: a PDF_TEXT row names the version its quads were measured
-- on, exactly then, and never beside a NULL file_id (the pair key would not
-- check it). Inert until a PDF highlight is written.
ALTER TABLE "highlight_anchor" ADD CONSTRAINT "highlight_anchor_file_version_check" CHECK (
    ("file_version_id" IS NOT NULL) = ("selector_kind" IS NOT DISTINCT FROM 'PDF_TEXT'::"selector_kind")
    AND ("file_version_id" IS NULL OR "file_id" IS NOT NULL)
);

-- A note is null or a note, never a blank: the writer stores whitespace as
-- null, and this keeps any other writer honest.
ALTER TABLE "highlight"
  ADD CONSTRAINT "highlight_note_not_blank_check"
  CHECK ("note" IS NULL OR btrim("note") <> '');

-- A highlight is its anchor: when the anchor goes, so does the highlight.
-- The target FKs cascade to highlight_anchor alone (deleting a doc, a post, a
-- file, an annotation or a comment), which would leave the parent highlight
-- with no passage, invisible to every reader and never Done. A trigger rather
-- than a delete through the parent at each call site, so a cascade, a script
-- and raw SQL are caught alike. When the highlight is deleted first, its
-- cascade fires this too, and the DELETE finds nothing.
CREATE FUNCTION public.highlight_anchor_delete_highlight() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_catalog
AS $$
BEGIN
  DELETE FROM "highlight" WHERE id = OLD.highlight_id;
  RETURN NULL;
END;
$$;

CREATE TRIGGER highlight_anchor_delete_highlight
  AFTER DELETE ON "highlight_anchor"
  FOR EACH ROW EXECUTE FUNCTION public.highlight_anchor_delete_highlight();

-- A color is null (the yellow), a preset's name, or #rrggbb in lower case:
-- what src/lib/highlight-color.ts writes and paints, and nothing a style
-- could be given beyond it.
ALTER TABLE "highlight"
  ADD CONSTRAINT "highlight_color_check"
  CHECK ("color" IS NULL OR "color" IN ('green', 'blue', 'pink') OR "color" ~ '^#[0-9a-f]{6}$');
