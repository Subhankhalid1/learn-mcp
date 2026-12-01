// How the tools tell listening clients that the list of notes changed.
//
// The tools live in server.ts, and the handler lives in index.ts, and index.ts
// imports server.ts. To avoid an import loop, index.ts hands the handler's notify
// controls to this module once, when the Worker starts. That is the only thing kept
// here, and it holds nothing about any request.

type ResourceListNotifier = { resourcesChanged(): void };

let notifier: ResourceListNotifier | undefined;

// Called once from index.ts, right after the handler is created.
export function bindNotifier(handlerNotify: ResourceListNotifier) {
  notifier = handlerNotify;
}

// Called after a note is created or deleted. It reaches only clients that have an
// open subscriptions/listen stream on the same handler (see NOTES.md). It must
// never make a tool fail, so any error is logged and swallowed.
export function notifyNotesListChanged() {
  try {
    notifier?.resourcesChanged();
  } catch (error) {
    console.error("could not send resources list-changed notification", error);
  }
}
