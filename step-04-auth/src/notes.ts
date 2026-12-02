import { env } from "cloudflare:workers";
import type { Identity } from "./identity";

// Everything the tools and the resources both need to know about a note.
//
// Every note lives in Workers KV under a key that starts with WHO owns it:
//
//     org:<companyId>:user:<userId>:note:<noteId>
//
// Every read, write, delete and list goes through the two functions below, which build the
// key from the caller's identity. The identity comes from the verified token (see
// identity.ts), never from a tool argument. So a person can only ever reach keys that start
// with their own company and user ID, and there is no way to ask for anyone else's.
// Nothing about a note is ever kept in the Worker's memory.

export const CATEGORIES = ["call", "meeting", "follow_up", "pricing", "other"] as const;

// A note ID is `note_` plus 12 hex characters. One pattern, used by tools and resources.
export const NOTE_ID_PATTERN = /^note_[a-f0-9]{12}$/;

export type Note = {
  id: string;
  title: string;
  body: string;
  category: (typeof CATEGORIES)[number];
  createdAt: string;
};

// What a list needs about each note, stored as KV metadata so listing
// never has to read every note's full body.
export type NoteSummary = Pick<Note, "title" | "category" | "createdAt">;

export type NoteListItem = NoteSummary & { id: string };

// A company or user ID goes into a key between colons. If one ever contained a colon it
// could be made to look like a different company or user, so refuse it. (Better Auth's IDs
// are letters and digits, so this never trips for real people.)
function segment(value: string, what: string): string {
  if (!value || value.includes(":")) throw new Error(`Refusing to build a storage key from an unsafe ${what}.`);
  return value;
}

// Where one person's notes start. Listing uses exactly this prefix, and nothing else.
export const notePrefix = (identity: Identity) =>
  `org:${segment(identity.companyId, "company id")}:user:${segment(identity.userId, "user id")}:note:`;

export const noteKey = (identity: Identity, noteId: string) => `${notePrefix(identity)}${noteId}`;

// Lists the caller's own notes, newest first, optionally only one category. KV returns at
// most 1000 keys per call, so `complete` is false when there may be more notes.
export async function listNoteSummaries(
  identity: Identity,
  category?: Note["category"],
): Promise<{ notes: NoteListItem[]; complete: boolean }> {
  const prefix = notePrefix(identity);
  const listed = await env.NOTES.list<NoteSummary>({ prefix, limit: 1000 });
  const notes = listed.keys
    .filter((key) => key.metadata && (!category || key.metadata.category === category))
    .map((key) => ({ id: key.name.slice(prefix.length), ...key.metadata! }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { notes, complete: listed.list_complete };
}

// Reads one of the caller's own notes. Someone else's note, or one that does not exist,
// gives the same answer (null), so a caller cannot even tell that a note exists.
export async function readNote(identity: Identity, noteId: string): Promise<Note | null> {
  if (!NOTE_ID_PATTERN.test(noteId)) return null;
  return env.NOTES.get<Note>(noteKey(identity, noteId), "json");
}

// The URI a note is published at as an MCP resource.
export const noteUri = (id: string) => `note://${id}`;
