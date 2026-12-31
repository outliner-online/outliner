# Saved SELECT refresh

Grid, Kanban and Calendar store an optional numeric `refreshIntervalSeconds` on the
Y.Map that owns the saved query. Absence means off. Only integers from 10 to
86400 are active. Invalid stored values stay untouched and disable periodic starts.
Saving a setting changes the shared definition. Refresh now and timer runs only
execute the local SELECT.

For a new consumer such as a named dataset, create one `SelectRefresh` per mounted
query. Bind `SelectRefreshControls` to that query's map, the live editor permission
and the normal SELECT start function. Key the mount by the definition and access
lifetime. An interval edit alone should leave query evidence and drafts intact.

Call `begin()` on invalidation, including debounce and normal change-driven starts.
Only the current execution may call `settle()` after accepting rows, or
`settle(message)` after failure. The query owner fences obsolete completions,
revokes stale write authority and disposes the session. The controls own the
settings observer, visibility listener and timeout. A hidden document retains one
deadline. Settlement or an interval change replaces that deadline.
