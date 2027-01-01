"use client";

import { useEffect, useRef, useState, useTransition, type RefObject } from "react";
import { createPortal } from "react-dom";
import { autoUpdate, computePosition, flip, offset, shift } from "@floating-ui/dom";
import { HIGHLIGHT_NOTE_MAX_LENGTH, normalizeHighlightNote } from "@/lib/highlight-note";
import { HIGHLIGHT_PRESETS, highlightLayer, isCustomHighlightColor, parseHighlightColor } from "@/lib/highlight-color";
import { highlightSpanSelector } from "./highlight-dom";
import { useHighlights } from "./highlights-context";
import composerStyles from "@/components/annotation/AnnotationComposer.module.css";
import styles from "./Highlights.module.css";

// docs/HIGHLIGHTS.md — what a click on a highlight opens: its note, who made
// it when that wasn't the viewer, and Remove. Placed by floating-ui against the
// highlight's first span, found by id on every measure rather than held: the
// live tap replaces the article's DOM on each remote update, so a held element
// would be a detached one a keystroke later. Rendered into <body>, since a
// note's body sits in a box that masks whatever it holds, a fixed child
// included (ClampedBody). `containerRef` is the body its highlight is in. The caller keys it on the open
// highlight's id, so opening another starts with no edit or error carried over.
//
// Its color is chosen here and only here: the selection's Highlight button
// offers none, and takes the color this tab last picked (highlights-context).
// The swatches are the four presets, then each picked color already on this
// doc's highlights, then the picker.
export default function HighlightPopover({ containerRef }: { containerRef: RefObject<HTMLElement | null> }) {
  const ctx = useHighlights();
  const popoverRef = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const pickerRef = useRef<HTMLInputElement>(null);

  const highlight = ctx?.openId ? (ctx.highlights.find((h) => h.id === ctx.openId) ?? null) : null;
  const openId = highlight?.id ?? null;
  const setOpenId = ctx?.setOpenId;

  useEffect(() => {
    const popover = popoverRef.current;
    const container = containerRef.current;
    if (!openId || !popover || !container) return;
    const span = () => container.querySelector<HTMLElement>(highlightSpanSelector(openId));
    const reference = {
      getBoundingClientRect: () => span()?.getBoundingClientRect() ?? new DOMRect(-9999, -9999, 0, 0),
    };
    const place = () => {
      computePosition(reference, popover, {
        strategy: "fixed",
        placement: "bottom-start",
        middleware: [offset(6), flip(), shift({ padding: 8 })],
      }).then(({ x, y }) => {
        popover.style.left = `${x}px`;
        popover.style.top = `${y}px`;
      });
    };
    return autoUpdate(reference, popover, place);
  }, [openId, containerRef]);

  // A note typed and not saved holds the popover open (`holdOpen`), so only
  // Save and Cancel end an edit that has something to lose.
  const holdOpen = ctx?.holdOpen;
  const unsaved = editing && normalizeHighlightNote(draft) !== (highlight?.note ?? null);
  useEffect(() => {
    if (!holdOpen || !unsaved) return;
    holdOpen(true);
    return () => holdOpen(false);
  }, [holdOpen, unsaved]);

  // Escape, or a press anywhere but the popover or a highlight (a press on
  // another highlight opens that one instead, by its own click), closes it,
  // unless it is held.
  useEffect(() => {
    if (!openId || !setOpenId) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpenId(null);
    };
    const onDown = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (popoverRef.current?.contains(target as Node)) return;
      if (target?.closest?.("[data-highlight-ids]")) return;
      setOpenId(null);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, [openId, setOpenId]);

  // The picker saves on its native `change`, when the person settles on a
  // color, rather than on React's onChange, which is the `input` event and
  // fires for every step of a drag across the color field.
  const setColor = ctx?.setColor;
  useEffect(() => {
    const picker = pickerRef.current;
    if (!picker || !openId || !setColor) return;
    const onChange = () => {
      const color = parseHighlightColor(picker.value);
      if (color === undefined) return;
      setError(null);
      startTransition(async () => {
        const message = await setColor(openId, color);
        if (message) setError(message);
      });
    };
    picker.addEventListener("change", onChange);
    return () => picker.removeEventListener("change", onChange);
  }, [openId, setColor, editing]);

  if (!ctx || !highlight) return null;

  const current = parseHighlightColor(highlight.color) ?? null;
  // Picked colors on this doc's highlights, each once, in the order they were made.
  const pageColors = [...new Set(ctx.highlights.map((h) => h.color).filter(isCustomHighlightColor))];
  const pickerStart = isCustomHighlightColor(current) ? current : pageColors.at(-1);
  const swatches: { color: string | null; label: string }[] = [
    ...HIGHLIGHT_PRESETS.map((p) => ({ color: p.key === "yellow" ? null : p.key, label: p.label })),
    ...pageColors.map((c) => ({ color: c, label: c })),
  ];

  function choose(color: string | null) {
    if (!ctx || !highlight || color === current) return;
    setError(null);
    startTransition(async () => {
      const message = await ctx.setColor(highlight.id, color);
      if (message) setError(message);
    });
  }

  function remove() {
    if (!ctx || !highlight) return;
    setError(null);
    startTransition(async () => {
      try {
        await ctx.remove(highlight.id);
      } catch {
        setError("That highlight couldn't be removed; try again.");
      }
    });
  }

  function saveNote() {
    if (!ctx || !highlight) return;
    setError(null);
    startTransition(async () => {
      const message = await ctx.editNote(highlight.id, draft);
      if (message) setError(message);
      else setEditing(false);
    });
  }

  return createPortal(
    <div ref={popoverRef} className={styles.popover} data-testid="highlight-popover" role="dialog" aria-label="Highlight">
      {editing ? (
        <textarea
          className={styles.noteField}
          value={draft}
          maxLength={HIGHLIGHT_NOTE_MAX_LENGTH}
          rows={3}
          autoFocus
          placeholder="Why this passage is highlighted"
          onChange={(event) => setDraft(event.target.value)}
        />
      ) : highlight.note ? (
        <p className={styles.note}>{highlight.note}</p>
      ) : (
        <p className={styles.noNote}>Highlighted for you alone.</p>
      )}
      {highlight.by && !editing && <p className={styles.by}>Highlighted by {highlight.by}</p>}
      {!editing && (
        <div className={styles.swatches} role="group" aria-label="Color">
          {swatches.map((s) => (
            <button
              key={s.color ?? "yellow"}
              type="button"
              className={styles.swatch}
              style={{ backgroundImage: highlightLayer(s.color) }}
              aria-label={s.label}
              title={s.label}
              aria-pressed={s.color === current}
              disabled={pending}
              onClick={() => choose(s.color)}
            />
          ))}
          <label className={`${styles.swatch} ${styles.pickSwatch}`} title="Another color">
            +
            <input
              ref={pickerRef}
              type="color"
              className={styles.picker}
              aria-label="Another color"
              disabled={pending}
              {...(pickerStart ? { defaultValue: pickerStart } : {})}
            />
          </label>
        </div>
      )}
      <div className={composerStyles.buttonRow}>
        {editing ? (
          <>
            <button type="button" onClick={saveNote} disabled={pending} className={composerStyles.submit}>
              Save
            </button>
            <button type="button" onClick={() => setEditing(false)} className={composerStyles.cancel}>
              Cancel
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              onClick={() => {
                setDraft(highlight.note ?? "");
                setEditing(true);
              }}
              disabled={pending}
              className={composerStyles.submit}
            >
              {highlight.note ? "Edit note" : "Add note"}
            </button>
            {/* The house order: what this does on the left, and on the right
                what removes or dismisses it, together. */}
            <span className={styles.popoverEnd}>
              <button type="button" onClick={remove} disabled={pending} className={styles.removeButton}>
                Remove
              </button>
              <button type="button" onClick={() => ctx.setOpenId(null)} className={composerStyles.cancel}>
                Close
              </button>
            </span>
          </>
        )}
      </div>
      {error && <p className={composerStyles.error}>{error}</p>}
    </div>,
    document.body,
  );
}
