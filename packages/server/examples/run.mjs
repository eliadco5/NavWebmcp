// node examples/run.mjs — a NavWebMcp server in memory: two operations, the
// always-on discovery operations, and one execute() path for every call.
import { z } from "zod";
import {
  alwaysOnOperations, configure, defineOperation, execute, ok, fail, registerOperations,
} from "@navwebmcp/server";

const notes = [{ id: "n1", text: "Buy milk" }, { id: "n2", text: "Call Sam" }];

configure({
  roles: ["viewer", "owner"],
  platform: { name: "Notes", description: "A tiny note-taking app. Use explore() to see what it can do." },
  modules: [{ path: "notes", title: "Notes", description: "Read and delete notes." }],
  guides: { deleteNote: { sideEffects: "Deletes the note for good." } },
  user: (ctx) => ({ id: ctx.userId, displayName: ctx.userId === "u_1" ? "Dana" : "Someone" }),
});

registerOperations(
  ...alwaysOnOperations(),
  defineOperation({
    name: "listNotes", title: "List notes", description: "Every note.", module: "notes",
    permission: "read", roles: ["viewer"],
    inputSchema: {},
    outputSchema: { notes: z.array(z.object({ id: z.string(), text: z.string() })) },
    handler: async () => ok({ notes }),
  }),
  defineOperation({
    name: "deleteNote", title: "Delete a note", description: "Deletes one note by id.", module: "notes",
    permission: "write", roles: ["owner"], requiresConfirmation: true,
    inputSchema: { id: z.string() },
    outputSchema: { deleted: z.string() },
    preview: async ({ id }) => ok({ summary: `Delete note ${id}.` }),
    handler: async ({ id }) => {
      const i = notes.findIndex((n) => n.id === id);
      if (i < 0) return fail("NOT_FOUND", `No note ${id}.`);
      notes.splice(i, 1);
      return ok({ deleted: id });
    },
  }),
);

const dana = { userId: "u_1", role: "owner", token: "", actor: { type: "agent", userId: "u_1", role: "owner", assurance: "verified" } };
const show = (label, r) => console.log(`${label}:`, JSON.stringify(r.success ? r.data : r.error));

show("explore()", await execute("explore", {}, dana));
show("search('remove a note')", await execute("search", { query: "remove a note" }, dana));

const asked = await execute("deleteNote", { id: "n2" }, dana);
console.log("deleteNote without approval:", asked.success ? "ran" : `${asked.error.code}: ${asked.error.message}`);
const token = asked.success ? undefined : asked.error.confirmation.token;
show("deleteNote with the confirmation token", await execute("deleteNote", { id: "n2", confirmationToken: token }, dana));
show("invoke a batch", await execute("invoke", { calls: [{ name: "listNotes", args: {} }, { name: "getContext", args: {} }] }, dana));
show("a viewer tries to delete", await execute("deleteNote", { id: "n1" }, { ...dana, role: "viewer", actor: { ...dana.actor, role: "viewer" } }));
