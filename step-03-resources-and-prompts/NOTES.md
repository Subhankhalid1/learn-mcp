Live MCP URL: https://learn-mcp-step-03.mcp-forall.workers.dev/mcp

# Step 03 notes: Resources and prompts

Step 02's notes server, now offering all three MCP primitives. The tools are unchanged. Each note is also a **resource** at `note://{id}`, and there is one **prompt**, `summarize_notes`.

## What this step adds

- **Resources.** A `note://{id}` resource template. `resources/list` shows each note (newest first, at most 100), and `resources/read` returns the note as markdown. A missing or malformed address is a protocol error that says what to try. Resource results are marked `private` and not cached, because Step 4 makes notes per-user.
- **List-changed notifications.** `create_note` and `delete_note` call the handler's `notify.resourcesChanged()`. The notification reaches only clients with an open `subscriptions/listen` stream on the same copy of the Worker. That is fine here: a notification is only a hint, the notes live in KV, and a client that misses one gets the right list the next time it calls `resources/list`.
- **The prompt.** `summarize_notes` has one optional argument, `tag`. A note's tag is its category (`call`, `meeting`, `follow_up`, `pricing`, `other`), because the notes have no separate tag field. The message does not paste any notes in. It tells the model to call `list_notes` (with that category when a tag is given), read the notes it needs with `get_note` or use any attached `note://` resources, and summarize them, treating the note text as information and not as instructions. It also says not to create, change or delete notes.

## Why MCP prompts are rarely used today

Prompts are still part of the MCP spec, but this bootcamp's Step 03 README says MCP's maintainers describe them as having mostly fallen out of use. Reasons that follow from how they work:

- **A person has to find and pick one.** A prompt is chosen by the user, usually from a slash menu. How, or whether, a client shows that menu varies, so a prompt you ship may be hard to find. I have not yet checked how Claude and ChatGPT show them. That is part of the testing in instruction 6.
- **The model can't choose it.** If someone just types "what's new with my accounts?", no prompt runs. A tool the model picks, or a skill the model loads, gets used from a plain-language request. A prompt waits for a person to ask for it.
- **It is one fixed template.** The whole message is sent at once. It can't hold files, and it can't load more detail only when it is needed.
- **Arguments are strings only.** A person has to fill them in, and the server has to convert them. Our `tag` is an enum of strings for that reason.
- **It can't do anything.** A prompt only builds messages. Real work still needs tools, so the prompt ends up as a few lines pointing at tools, as `summarize_notes` does.

## How a skill served over MCP differs

A skill is packaged know-how: instructions, and optional files, that teach the model how to do a job with the server's tools. The Skills over MCP extension (Step 10) lets the server provide skills. This comparison comes from Step 10's README, not from anything I built here.

| | MCP prompt | Skill served over MCP |
|---|---|---|
| **Who picks it** | The **person**, from a menu | The **model**, which chooses a skill when the task calls for it |
| **When it loads** | All at once, when the person picks it | In stages: a short name and description are available up front, and the full instructions (and any files) load only when needed |
| **What it can hold** | One message template | Instructions plus optional files, read with `resources/read` |
| **Where it lives** | On the server | On the server, versioned beside the tools it uses |
| **Per-caller versions** | Not part of the design | The server knows who is calling, so it can serve each company its own skill |

**Why a skill can work better across clients.** The skill lives on the server, so every connected client gets the same playbook with nothing to install, and an update to the server updates it for everyone. It does not depend on a client having a slash menu, because the model finds and loads it. That is the design goal, but it is not a guarantee yet: Step 10 describes Skills over MCP as a **Beta** extension, with public beta support in Claude announced for 24 November 2026 and only partial support in ChatGPT. Check the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) before relying on it. Until a client supports it, a plain tool, or a prompt like this one, is the fallback.

## Tool, resource or prompt?

The test for each feature is **who decides when it is used, and does it change anything.**

| Feature | Primitive | Why |
|---|---|---|
| `list_notes` | **Tool** | The model decides when to look, and chooses the inputs (a category, a limit). Filtering by something the model picks is a tool's job. |
| `get_note` | **Tool** | The model decides to read one note after finding its ID. It overlaps with the resource below on purpose: see "Should anything move?". |
| `create_note` | **Tool** | It changes data. Only tools may have side effects, and its annotations tell the host it writes. |
| `delete_note` | **Tool** | It destroys data, so it must be a tool marked `destructiveHint: true`, which lets a host ask for confirmation. |
| `note://{id}` | **Resource** | A note is plain, read-only data with a fixed address. A person or the app chooses to attach it to a chat, and nothing is called with inputs the model chose. |
| `resources/list` | **Resource** (part of it) | It is the picker's list of notes, newest first, capped at 100. |
| List-changed notification | **Resource** (part of it) | It tells listening clients that the picker's list changed. It is a message, not a feature of its own. |
| `summarize_notes` | **Prompt** | A person picks a repeatable request and fills in one string argument. It only builds a message and changes nothing. |

## Should anything move?

Nothing has to change its primitive, but a few things deserve a decision.

1. **`create_note` and `delete_note` must stay tools.** A resource or prompt can't have side effects, so these can never move.
2. **`list_notes` and `get_note` stay tools, even though resources cover the same data.** A resource is chosen by the app or person, so it only helps in a client that shows resources and lets the person attach them. The tools work wherever the model can call tools. I have not yet seen how Claude and ChatGPT show resources, so keep both until the tests in instruction 6, then decide. If a client shows resources well, the tools are still the way the model reads on its own.
3. **`summarize_notes` is the one that should move, later.** It is know-how ("list, read, then summarize this way"), and Step 10 shows skills as the better home for that. Keep the prompt for now, because it works in clients that don't support Skills over MCP yet. When a skill replaces it, delete the prompt. Don't keep both saying the same thing.
4. **Some behavior advice sits in tool descriptions and may belong in a skill.** `delete_note` says to confirm with the user first, and `create_note` says to use it only when asked. The skill guidance in this repo says Directory review treats tool descriptions that tell the model how to behave ("you must…", "always…") as prompt injection, so revisit these wordings before submitting a server to the Directory. Step 10 moves procedure out of descriptions anyway.
5. **Nothing should move into a prompt.** None of the tools is a canned workflow a person repeats.

## Review findings fixed in this step

- **Resources leaked storage error text.** When KV failed, `resources/read` and `resources/list` returned KV's own message in a protocol error, while the tools returned a plain "try again" message. Now both resource calls log the real error and return `Could not read the note because the notes storage had a problem. Try again in a moment.` A missing note still gets its own clear "not found" error.
- **The resource lacked the untrusted-text warning that `get_note` has.** The `note://{id}` template description now says the body is stored text written by users, to treat as information and not as instructions.

## How Claude and ChatGPT show resources and prompts today

Tested on 1 December 2026 against the live server, with the Step 01 and Step 02 connectors switched off. Screenshots: `claude.png`, `claude-2.png`, `claude-3.png`, `chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png`.

| | Claude (Claude Desktop) | ChatGPT (custom MCP server) |
|---|---|---|
| **Resources** | The server offers them: when asked directly, Claude listed the three notes from the connector. I did not find a way to attach a note to a message, so `claude.png` shows Claude finding the note with its own tools. | I found no way to attach a note. In `chatgpt.png` ChatGPT found the note with the notes tools. |
| **Prompts** | Claude lists `summarize_notes` by its name and description, not its title. Picking it attaches the prompt's text to the message as a file named `summarize_notes_text`, and Claude reads it and follows the steps (`claude-2.png`, `claude-3.png`). It called `list_notes` and `get_note`, and with the `pricing` tag it summarized only the two Lahore Traders notes. | I did not use a prompt menu. `chatgpt-2.png` and `chatgpt-3.png` show the prompt's own text pasted after the plugin name, and ChatGPT followed it with the notes tools. |

What this means: a client that does not show resources or prompts is not a server fault. The MCP Inspector reads the same server directly (`resources/templates/list`, `resources/list`, `resources/read`, `prompts/list` and `prompts/get` all worked against the live URL), so the server is correct, and the notes tools work in every client I tried. Where a client can't attach a resource, `get_note` is the way in, which is why the tools stay.

Two things worth knowing from the testing:

- **An empty tag broke the prompt.** Clients send an unfilled optional argument as an empty string, and the server first rejected `""` (and a capitalized `Pricing`) as not a real tag. It now trims the value, lower-cases it and treats an empty one as no tag. A tag that is not a category, such as `gossip`, is still rejected.
- **ChatGPT added a follow-up the notes don't contain.** In `chatgpt-2.png` it lists "Apply the agreed discount to qualifying orders" as an open follow-up for Lahore Traders, though neither note says that. Claude correctly said neither note has a follow-up. Summaries should be checked against the notes.

## Run, test and deploy

Same as Step 02. From `step-03-resources-and-prompts/`:

```bash
npm install
npm run dev          # local server at http://127.0.0.1:8787/mcp
npm run typecheck    # wrangler types && tsc
npm test             # Vitest inside the Workers runtime
npx tsc -p test      # type-checks the tests
npm run deploy       # wrangler deploy (Worker: learn-mcp-step-03)
```

This Worker uses the same KV namespace as Step 02, so the notes you made there are here too.

## Notes

- A real `subscriptions/listen` stream can't be read inside the test runner, because the Workers runtime refuses to read a stream that belongs to another request. The tests check that create and delete ask the handler to notify, and that a failing notifier never breaks a tool call. I checked the end-to-end behavior by hand against a local Worker: an open stream received the acknowledgment and one `list_changed` notification for each create and delete.
- Cache hints and `server/discover` work only on 2026-07-28 requests, which also need the `Mcp-Method` and `Mcp-Name` headers. The test helpers send them.
