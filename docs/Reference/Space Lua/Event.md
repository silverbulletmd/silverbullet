---
description: A named signal that plugs and Lua scripts can listen to and react to.
tags: glossary
references:
- client/plugos/event.ts
- plug-api/types/event.ts
- plug-api/syscalls/event.ts
---
SilverBullet has its own event bus that allows different parts of the system to communicate. Events are the foundation for much of SilverBullet’s extensibility — features like [[Reference/Space Lua/Service]], [[Virtual Pages]], widgets, and custom indexing are all built on top of events.

# Subscribing to events
Use `event.listen` to subscribe to an event:

```space-lua
event.listen {
  name = "editor:pageLoaded",
  run = function(e)
    print("Loaded page: " .. e.data[1])
  end
}
```

The `run` callback receives an event table with `name` and `data`. When an event is dispatched with a single payload it is passed as `e.data`; multi-argument core events such as `editor:pageLoaded` pass positional arguments in `e.data` (e.g. `e.data[1]` for the page name). To inspect what data an event provides, add a `print` call and check the [[Log|logs]].

# Dispatching events
You can dispatch your own custom events:

```space-lua
event.dispatch("my-custom-event", {message = "Hello!"})
```

Other scripts can then listen for `my-custom-event`.

# Built-in events
Here is a list of built-in events triggered by SilverBullet’s core:

## Editor events
* `editor:init`: Editor has initialized
* `editor:pageLoaded`: A page has been loaded in the editor
* `editor:pageReloaded`: A page was reloaded (e.g. after being changed on disk)
* `editor:pageSaving`: A page is about to be saved
* `editor:pageSaved`: A page has been saved
* `editor:pageCreating`: A page is being created (can return content — used by [[Virtual Pages]])
* `editor:pageModified`: A change was made to the document (fires in real-time)
* `editor:documentSaving`: A document (non-page file) is about to be saved
* `editor:documentSaved`: A document was saved
* `editor:modeswitch`: Toggled between [[Vim]] mode and normal mode
* `editor:fold`: Code was folded in the editor
* `editor:unfold`: Code was unfolded in the editor

## Interaction events
* `page:click`: User clicked a location on the page
* `editor:complete`: Editor completion triggered — return completion results to extend [[Features/Completion]]
* `slash:complete`: Slash completion triggered — return completion results
* `editor:lint`: Lint request — return errors to show in the editor

## System events
* `page:index`: A page has changed and needs to be indexed (used by [[Reference/Concepts/Object]] indexing)
* `file:renamed`: Pages or documents were renamed from inside SilverBullet (`Page: Rename`, a prefix or folder rename, the [[Space Tree]]). Receives a list of `{from, to}` file paths, with `.md` on pages. Renames made outside SilverBullet don't fire it.
* `index:ready`: The [[Object Index]] is complete and can be queried. Fires once per boot: right after scripts load when the index was already built, otherwise when the initial index or a reindex finishes. Also fires after `Space: Reindex`
* `index:scriptsLoaded`: Scripts were loaded (at boot or on `System: Reload`) into a complete [[Object Index]] that this client keeps. Use it to bring objects derived from configuration up to date, for example after a tag's definition changed. Doesn't fire while the index is being built, since that indexes every file with the scripts already loaded.
* `plugs:loaded`: Plugs were loaded
* `cron:secondPassed`: One second has passed (useful for implementing periodic behavior)

## Widget events
* `hooks:renderTopWidgets`: Top widgets requested to render — return widgets to display above the page content **Deprecated:** define a `page-top` view instead — see [[Reference/Concepts/Widget#Showing a widget above or below every page]].
* `hooks:renderBottomWidgets`: Bottom widgets requested to render — return widgets to display below the page content **Deprecated:** define a `page-bottom` view instead — see [[Reference/Concepts/Widget#Showing a widget above or below every page]].

# All subscribed events
Here’s a dynamically generated list of events that this SilverBullet instance has subscribed to, to give a sense of what’s there:
${query[[
  from event.listEvents()
  where not _:startsWith("service:")
  order by _
]]}

See [[API/event]] for the full API reference.
