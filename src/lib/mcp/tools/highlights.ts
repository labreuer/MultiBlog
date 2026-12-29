import { z } from "zod";
import { HIGHLIGHT_NOTE_MAX_LENGTH } from "@/lib/highlight-note";
import { defineTool, listedName, objectRef, quoteFields, versionString } from "../tool";
import { highlightFor, removeHighlightsFor } from "../highlight-writes";

// docs/HIGHLIGHTS.md, docs/MCP.md §15 — highlight and unhighlight.

const highlight = z.strictObject({
  ...quoteFields,
  version: versionString.optional().describe("The doc's version you read the quote at. Not for a note, which is matched as it is now."),
  note: z.string().max(HIGHLIGHT_NOTE_MAX_LENGTH).optional().describe("Why it is highlighted, for the person: what is left to do there, say."),
  color: z
    .string()
    .max(20)
    .optional()
    .describe('yellow (the default), green, blue, pink, or "#rrggbb". On a passage already highlighted, sets its color.'),
});

export const highlightTool = defineTool({
  name: "highlight",
  scope: "WRITE",
  description: `Highlight passages of a doc, or of a note on one, for the person alone — what they still need to answer, check or come back to. Nobody else sees a highlight, and the person marks each Done on the doc when it is dealt with. Each passage is a quote, as for ${listedName("add_note")}, copied from a format:"text" read, or a long one by its first and last words (start, end); send the read's version. A note says why, briefly. Every passage is checked first, and one that isn't there refuses the call, naming it. A color groups or ranks passages when the person asks for that (say, green for agreed, pink for disputed); leave it out otherwise. A passage already highlighted comes back with existing:true and its note unchanged, even if the doc has changed since, so a retry is safe; give it a color to recolor it. ${listedName("read")} with include:["highlights"] on the doc lists the ones already there.`,
  input: z.strictObject({
    on: objectRef.describe("The doc; or a note on it, by the note's id or its card's URL, to highlight in the note's own words."),
    highlights: z.array(highlight).min(1).max(50),
  }),
  output: z.looseObject({ on: z.string(), highlights: z.array(z.looseObject({ id: z.string(), quote: z.string() })), total: z.number() }),
  readOnly: false,
  destructive: false,
  searchHint: "highlight mark passage respond todo remind person",
  async run(args, ctx) {
    return highlightFor(ctx, args) as Promise<never>;
  },
});

export const unhighlightTool = defineTool({
  name: "unhighlight",
  scope: "WRITE",
  description: `Remove the person's highlights from a doc and the notes on it, or from one note: by the ids ${listedName("read")} with include:["highlights"] gives, or all:true for every one there. Do it when the person says a passage is dealt with, or asks for the highlights to be redone.`,
  input: z.strictObject({
    on: objectRef.describe("The doc, its notes included; or one note, by its id or its card's URL."),
    ids: z.array(z.string().min(1).max(100)).min(1).max(200).optional(),
    all: z.boolean().optional(),
  }),
  output: z.looseObject({ on: z.string(), removed: z.number(), left: z.number() }),
  readOnly: false,
  destructive: true,
  searchHint: "highlight remove clear done unmark",
  async run(args, ctx) {
    return removeHighlightsFor(ctx, args) as Promise<never>;
  },
});
