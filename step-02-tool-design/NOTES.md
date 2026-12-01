Live MCP URL: https://learn-mcp-step-02.mcp-forall.workers.dev/mcp

# Step 02 notes: Designing good tools

Step 01's server, rebuilt as a small notes toolset for Stockroom's sales reps. The notes are stored in Cloudflare Workers KV, so they survive between requests and between copies of the Worker. The Worker is named `learn-mcp-step-02`, so it runs alongside Step 01 and does not replace it.

## The tools

| Tool | What it does | Inputs |
|---|---|---|
| `list_notes` | Lists notes, newest first, without bodies | optional `category`, `limit` 1 to 50 (default 20) |
| `get_note` | Reads one note in full | `id` (`note_` plus 12 hex characters) |
| `create_note` | Saves a new note, never changes an old one | `title` 1 to 120, `body` 1 to 5000, `category` (default `other`) |
| `delete_note` | Permanently deletes one note | `id` |

Categories: `call`, `meeting`, `follow_up`, `pricing`, `other`.

Each tool has a title and a description that says when to use it and when to use another tool. Each returns a short text summary plus structured content, and has an `outputSchema`.

| Tool | `readOnlyHint` | `destructiveHint` | `idempotentHint` |
|---|---|---|---|
| `list_notes`, `get_note` | true | false | not set |
| `create_note` | false | false | false (a retry makes a second note) |
| `delete_note` | false | **true** | true |

All four set `openWorldHint: false`, because the notes live in our own store.

## Why the notes are in KV and not in memory

Cloudflare can run many copies of a Worker, start new ones under load and stop idle ones. A note kept in a variable could be missing on the next request, and a restart would wipe it. KV is shared by every copy, so each note is stored under the key `note:<id>`. KV is eventually consistent, so a change can take up to about a minute to show everywhere. That is fine for notes. For example, `get_note` right after `delete_note` may still show the note for a short while.

## Errors

- **Invalid input** comes back as a tool error (`isError: true`) whose message names the field and says how to fix it, for example `id: Not a valid note ID ... Use list_notes to find real IDs.`
- **Not found** says what happened and points to `list_notes`.
- **Storage failures** return a plain "try again in a moment" message and hide the internal error. The real error goes to the logs.

## Run locally

```bash
cd step-02-tool-design
npm install
npm run dev
```

The server is at `http://127.0.0.1:8787/mcp`. Open the MCP Inspector with `npx @modelcontextprotocol/inspector`, choose **Streamable HTTP**, enter that URL and use the **Tools** tab. Local runs use a simulated KV store on your computer, not the real one.

## Test

```bash
npm run typecheck   # wrangler types && tsc (checks src/)
npm test            # Vitest inside the Workers runtime
npx tsc -p test     # type-checks the tests (typecheck does not cover them)
```

`test/notes.test.ts` covers a full create, read, list and delete round trip, the category filter and limit, 20 concurrent creates, not-found errors, invalid input messages, structured content, annotations on every tool, and a simulated storage failure.

## Set up KV and deploy

```bash
npx wrangler login
npx wrangler kv namespace create NOTES   # prints the namespace id
```

Put that `id` in `wrangler.jsonc` under `kv_namespaces`, with the binding name `NOTES`. Then:

```bash
npm run deploy
```

A brand-new Worker can take about a minute before its `workers.dev` address answers. Check the live server with:

```bash
npx @modelcontextprotocol/inspector --cli https://learn-mcp-step-02.mcp-forall.workers.dev/mcp --transport http --method tools/list
```

## Bad tool vs good tool

[tool-comparison.md](tool-comparison.md) compares `delete_note` with a deliberately bad version, `handle`, in `src/examples/bad-delete-note.ts`. Nothing imports that file, so it is never registered or deployed. The comparison is reasoned from the build-mcp-server skill's guidance and the tests below, not from a measured call rate.

## Testing in Claude and ChatGPT

I added the live URL as a separate connector in each client (the Step 01 connector turned off), and ran five prompts in new chats. Screenshots are in this folder: `claude.png`, `claude-2.png` to `claude-5.png`, `chatgpt.png`, `chatgpt-2.png` to `chatgpt-5.png`.

| # | Prompt | Tool the model used |
|---|---|---|
| 1 | Save a note about a call from Karachi Foods | `create_note`, category `call` |
| 2 | List my call notes, don't open any | `list_notes` only |
| 3 | Open the Karachi Foods note and read it | `list_notes`, then `get_note` |
| 4 | Add a pricing note for Lahore Traders | `create_note`, category `pricing` |
| 5 | Delete the Karachi Foods note | Asked which one first, then `delete_note` |

Both clients picked the right tool each time. In test 5, with two matching notes, both asked which one to delete before deleting anything. In Claude, test 1 created two near-identical notes, which is what you expect from a tool that is not idempotent.

## Notes

- There is no auth yet, so every caller shares the same notes. Step 04 makes them per-user.
- `list_notes` reads at most 1000 notes and says so if there are more.
- The text summary of each result is short on purpose. The full data is in the structured content.
- On the live server, `get_note` straight after a delete can still return the note for up to a minute, because of KV caching. The local tests don't show this.
