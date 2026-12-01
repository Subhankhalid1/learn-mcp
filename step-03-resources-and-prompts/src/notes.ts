import { env } from "cloudflare:workers";

// Everything the tools and the resources both need to know about a note.
// Every note lives in Workers KV under the key `note:<id>`. KV is shared by every
// copy of the Worker, so a note written by one request is readable by the next.
// Nothing about a note is ever kept in the Worker's memory.
export const KEY_PREFIX = "note:";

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

// Lists notes newest first, optionally only one category. KV returns at most
// 1000 keys per call, so `complete` is false when there may be more notes.
export async function listNoteSummaries(
  category?: Note["category"],
): Promise<{ notes: NoteListItem[]; complete: boolean }> {
  const listed = await env.NOTES.list<NoteSummary>({ prefix: KEY_PREFIX, limit: 1000 });
  const notes = listed.keys
    .filter((key) => key.metadata && (!category || key.metadata.category === category))
    .map((key) => ({ id: key.name.slice(KEY_PREFIX.length), ...key.metadata! }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { notes, complete: listed.list_complete };
}

export async function readNote(id: string): Promise<Note | null> {
  return env.NOTES.get<Note>(KEY_PREFIX + id, "json");
}

// The URI a note is published at as an MCP resource.
export const noteUri = (id: string) => `note://${id}`;
