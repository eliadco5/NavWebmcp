import { stamp } from "@/lib/provenance";
import { LIMITS, atByteCapacity, atCapacity, newId } from "./limits";
import { z } from "zod";
import { defineOperation } from "@navwebmcp/server";
import { ok } from "@navwebmcp/server";
import { shiftNotes } from "@/lib/seed/frontoffice";
import { ShortText, LongText, ShiftNoteSchema } from "./schemas";

export const addShiftNote = defineOperation({
  name: "addShiftNote",
  title: "Add Shift Note",
  description: "Add a handover note for the current shift.",
  permission: "write",
  roles: ["support", "admin"],
  module: "frontoffice.shifts",
  tags: ["shift", "handover", "note", "next shift", "leave"],
  inputSchema: {
    note: LongText().min(1).max(1000).describe("Handover note content"),
    author: ShortText(100).min(1).describe("Name or ID of the staff member adding the note"),
  },
  outputSchema: ShiftNoteSchema.shape,
  async handler({ note, author }, ctx) {
    const notes = shiftNotes();
    // 3.11.4: bounded, and an id unique across instances.
    const full = atCapacity(notes.length, LIMITS.shiftNotes, "shift notes");
    if (full) return full;
    const heavy = atByteCapacity(notes, "shift notes");
    if (heavy) return heavy;
    const id = newId("sn");
    const createdAt = new Date().toISOString();
    const date = createdAt.slice(0, 10);
    // `author` is whatever the caller typed; createdBy is who actually did it.
    const entry = { id, note, author, createdAt, date, createdBy: stamp(ctx, createdAt) };
    notes.push(entry);
    return ok(entry);
  },
});
