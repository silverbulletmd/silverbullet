Adds a command for toggling read-only mode.

```space-lua
-- priority: 10
function toggleReadOnlyMode()
  local ro = editor.getUiOption("forcedROMode")
  ro = not ro
  editor.setUiOption("forcedROMode", ro)
  editor.rebuildEditorState()
  if ro then
    editor.flashNotification("Read-only mode enabled")
  else
    editor.flashNotification("Read-only mode disabled")
  end
end

if system.getMode() == "rw" then
  command.define {
    name = "Editor: Toggle Read Only Mode",
    run = toggleReadOnlyMode
  }
end
```
