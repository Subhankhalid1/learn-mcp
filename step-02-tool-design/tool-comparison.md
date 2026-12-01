# Bad tool vs good tool: `handle` and `delete_note`

Both tools try to delete a note. The bad one is in [src/examples/bad-delete-note.ts](src/examples/bad-delete-note.ts) and is never registered. The good one is `delete_note` in [src/server.ts](src/server.ts).

The model never reads the code. It sees only a tool's name, description, input schema and annotations, and it picks a tool from those. So almost everything below is about what the model can see.

## Side by side

| | Bad: `handle` | Good: `delete_note` |
|---|---|---|
| **Name** | `handle`: says nothing about notes or deleting | `delete_note`: a verb and the thing it acts on |
| **Description** | None | "Permanently delete one note by its ID. This cannot be undone. Use this only when the user clearly asks to delete a specific note. If you only know a topic, use list_notes to find the ID, and confirm which note with the user first." |
| **Input** | `input`: any string, any length | `id`: must match `note_` plus 12 letters or digits |
| **Meaning of the input** | The code guesses: an ID or part of a title | Exactly one thing: an ID |
| **Annotations** | None | `destructiveHint: true`, so a host can ask before running it |
| **Next to the other tools** | Nothing tells it apart from them | Points to `list_notes` for finding the ID |
| **Result** | `ok`, whether or not anything was deleted | `Deleted note note_…: "title".`, or an error saying nothing was deleted |
| **Bad input** | Accepted, then guessed at | Rejected with a message saying what to fix |
| **Output schema** | None | Typed result: `deleted`, `id`, `title` |

## Why the good one gets called correctly more often

I reasoned this from the tool-design guidance in the build-mcp-server skill. I haven't measured it yet. Step 7 gives you five prompts to try in Claude and ChatGPT, and that is where you can check it with real calls.

1. **The model can choose it.** With no description and a vague name, `handle` looks like it could do anything, so the model may call it for tasks it can't do, or never call it for the one it can. `delete_note` says what it does, and also when to use it and when not to.
2. **The model can fill in the arguments.** A free `input` string gives the model nothing to aim at, so it might send an ID, a title, a sentence or a note's whole body. The ID pattern leaves one valid shape, and `list_notes` is named as the place to get one.
3. **A wrong call fails early and says why.** `delete_note` rejects a bad ID with "Use list_notes to find real IDs", so the model retries correctly. `handle` accepts anything, so a wrong call isn't an error. It just does something.
4. **It can't delete the wrong note by guessing.** `handle` removes the first loose match, so "Karachi" could remove any note that mentions Karachi. `delete_note` needs an exact ID, and checks the note exists before deleting.
5. **The result tells the truth.** `handle` answers `ok` even when nothing was deleted, so the model may tell the user a note is gone when it isn't. `delete_note` names the note it deleted, or says nothing was deleted.
6. **The host can protect the user.** `destructiveHint: true` lets a client ask for confirmation first. `handle` has no annotation, so the host can't tell it removes data.

## The idea to take away

A tool's name, description, schema, annotations and results are the whole interface, and they are what the model works from. The good tool took no more code to write. It spent that effort on the parts the model reads.
