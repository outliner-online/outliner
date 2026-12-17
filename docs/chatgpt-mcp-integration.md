# ChatGPT and Codex remote MCP operator guide

Outliner exposes a Streamable HTTP MCP server and an OAuth 2.0 authorization-code + PKCE bridge. A connection may be **read-only** (`outliner.read`) or **read/write** (`outliner.read outliner.write`). The connected identity is the Firebase `uid` from Google-backed Firebase Auth, and every tool uses the existing project authorization path. Enabling diagnostics never implicitly enables mutation.

## Public routes and environment

Publish one HTTPS origin, referred to below as `https://outliner.example.com`:

- MCP: `/mcp`
- authorization and token/refresh: `/oauth/authorize`, `/oauth/token`
- revocation and dynamic registration: `/oauth/revoke`, `/oauth/register`
- OAuth/OIDC discovery: `/.well-known/oauth-authorization-server`, `/.well-known/openid-configuration`
- MCP protected-resource discovery: `/.well-known/oauth-protected-resource/mcp` (the un-suffixed path is an alias)

The proxy must preserve HTTPS host/protocol forwarding headers and route `/mcp`, `/oauth/*`, and `/.well-known/*` to the same process. Set `OAUTH_ISSUER` to the exact public origin, set a long stable `OAUTH_ACCESS_TOKEN_SECRET` shared by every replica, and provide the same `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_PROJECT_ID`, and `VITE_FIREBASE_APP_ID` used by the web client. Firebase Admin credentials remain required. `OAUTH_STATIC_CLIENTS` is optional because PKCE dynamic registration is supported.

Do not commit secrets. Keep the short access-token lifetime and persistent refresh-token store. Refresh tokens retain their original scope and cannot upgrade a read-only grant. The consent page states whether access is read-only or read/write; request `outliner.write` only for a workflow that will mutate data. Google is the only supported sign-in provider.

## Discover outline IDs for semantic edits

Start with `list_pages({projectId})`. Pass a page's `id` as `parentId` to `list_children({projectId, parentId})` and repeat for nested items. Both tools follow tree order and include undated text. The `outline_items` projection used by `query_sql` omits undated text and cannot enumerate every page.

Use `get_item` to check an item's current content and revision. Use `get_subtree` for an ordered preview. If truncated, expand each incomplete parent with `list_children`. Use the node's public `id` for outline operations. Grid, Table, Calendar, Diagram and Kanban IDs identify referenced objects. A Kanban's separate `placementId` is specific to Kanban operations.

Both lists accept `limit` (1–500, default 100) and an optional `cursor`. Compare `returnedCount` with `totalCount` and follow `nextCursor` while `hasMore` is true. Keep the project and parent unchanged. Each call resumes after the last item in current sibling order. Changes can cause repeats or omissions. Restart without a cursor after `stale_cursor` or whenever you need a full current enumeration. For a consistent result, enumerate while the outline is unchanged.

`search_items` returns an object with `items`, `returnedCount`, `totalCount` and `hasMore`. When matches exceed the cap, narrow the query or walk the outline.

## Move a subtree

Call `move_item({projectId, itemId, expectedParentId, destination, operationId, dryRun?})` with both scopes and current membership. The whole subtree retains its IDs and concurrent content edits across pages in one project. Pages themselves stay at the root.

Use public IDs. For example, `destination: {parentId, position: {kind: "after", itemId: anchorId}}` requires the anchor to remain a direct child of that parent. Use `before` the same way, or omit the anchor for `first` and `last`. Only current parentage must match `expectedParentId`. A named destination follows its current page. Layouts accept only visual leaves.

Preview with `dryRun: true` to inspect `from`, `to`, neighbors, column span and checkbox rollup. Preview reserves nothing. Exact placement is a no-op. Use a nonblank operation ID up to 200 characters and keep arguments within 32 KiB of UTF-8 JSON. Identical pending calls join. Confirmed, no-op and uncertain results replay for five minutes after settlement in the same process. If `applied` is null, reconcile with outline reads before trying a new ID. Native YTree conflict resolution may supersede placement when concurrent or offline moves meet.

## Edit ordinary page text

Use `edit_item_text` for a body Text item. With both scopes and current project access, read its public ID from `list_children`, then read, edit and check the result. For a line reading “Meet Ada on Monday”, for example,

```js
get_item({ projectId, itemId });
edit_item_text({
    projectId,
    itemId,
    operationId: "meeting-42",
    edits: [{ oldText: "Ada", newText: "Lin" }, { oldText: "Monday", newText: "Friday" }],
});
get_item({ projectId, itemId }); // Meet Lin on Friday
```

Send 1–100 edits within 32 KiB of UTF-8 JSON and a nonblank operation ID of at most 200 characters. All selectors match the same current line at application time, exactly once each, including case, spaces and Unicode. Use disjoint spans. Empty replacement deletes, and a single empty selector fills an empty item. The result must contain no CR or LF. A change rolls up checkbox prefixes through the page as for insertion below.

Preview with `dryRun: true` to see proposed text and `wouldChange` without reserving anything. On missing, ambiguous or overlapping selectors, reread and choose unique context. Matching gives no original-character history guarantee. Unsynchronized overlapping edits converge through native Yjs rules without a guarantee of conflict-free semantic resolution.

Identical retries join pending work and replay the captured text and revision or unknown outcome for five minutes after settlement in this process only. After `applied: null` (`publication_unknown`), retry identical input with the same ID within that window and reconcile with a fresh read before issuing a new operation. Restart or expiry ends deduplication.

## Insert one outline item

Call `create_item({projectId, destination, text, operationId, dryRun?})` with both scopes and current project membership. Use a nonblank operation ID of up to 200 characters and at most 32 KiB of UTF-8 JSON arguments.

Use public node IDs from `list_pages` or `list_children`. Set `destination` to `{parentId, position}`. The Text page or Text container follows moves within the project. Use `{kind:"first"}`, `{kind:"last"}`, `{kind:"before", itemId}` or `{kind:"after", itemId}` in current child order. A reparented anchor returns `destination_changed` and a deleted anchor returns `not_found`.

Text is exact, including spaces and empty strings. CR, LF and malformed UTF-16 are invalid. Starting at the parent and including the page title, each checkbox with direct checkbox children becomes checked only when all of them are checked. Only exact `[ ] ` and `[x] ` prefixes count. Stop at the first other parent or one without checkbox children.

A dry run reports the current index and checkbox changes without reserving an ID or position. After storage acknowledgement, use the returned `itemId`, `parentId`, `pageId` and `node`. Identical retries join pending work and replay for five minutes after settlement in the same process. Changed input under that ID is refused. For `applied: null`, reconcile by item ID before trying another operation. Restart or expiry ends replay protection.

## Create an empty page

Call `create_page({projectId, title, operationId, dryRun?})` with both read and write scopes and current membership. Use a nonblank operation ID of at most 200 characters and at most 32 KiB of UTF-8 JSON arguments. The tool appends one childless Text page at the root and returns the stored title, public `pageId` and semantic `page` after storage confirms the write. Use that ID with `get_item` or `get_subtree`.

Malformed UTF-16, CR, LF and slash are invalid. The title is trimmed for storage and must be nonempty and different from `-`, `.` and `..`. Compare each literal title and, when `decodeURIComponent` succeeds once, its decoded spelling, trimming and lowercasing each. Invalid escapes contribute only the literal spelling. Any overlap with an existing page returns `validation_failed` with reason `page_title_conflict`. No suffix, reuse, rename or overwrite occurs.

A dry run returns the candidate title and `wouldChange` without reserving a name, ID or operation. Identical retries join pending work or replay its original result for five minutes after settlement in the same process. Changed input returns `operation_id_reused`. Replay ends on restart or expiry. An uncertain publication returns `internal_failure`, `applied: null` and a candidate ID. Inspect returned IDs and current state before choosing a new operation ID. Audit records identify the page and effect, omitting title and request body.

## Tool catalog

All successful results are JSON in the MCP text result. All tools require `outliner.read`; mutation tools, including `update_kanban_card` and `move_kanban_card`, also require `outliner.write`.

| Tool                        | Purpose and representative input                                                                                           | Result                                                                                                                                                                                        | Annotation                                                                  |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `resolve_url`               | `{"url":"https://host/Project/-/tables/table-id"}`                                                                         | Authorized stable project/entity IDs and kind                                                                                                                                                 | read-only                                                                   |
| `list_schedules`            | `{"projectId":"...","tableId":"...","referenceKind":"any"}`                                                                | Bounded Schedule discovery with write-target/SQL-reference kinds and cursors                                                                                                                  | read-only                                                                   |
| `get_schedule`              | `{"projectId":"...","ruleId":"..."}`                                                                                       | Exact stored rule/status, derived validation/dependencies, and next occurrences                                                                                                               | read-only                                                                   |
| `validate_schedule_rule`    | `{"projectId":"...","candidate":{...}}`                                                                                    | Non-persistent field/dependency preview and the chosen occurrence                                                                                                                             | read-only                                                                   |
| `update_schedule_rule`      | `{"projectId":"...","ruleId":"...","changes":{...},"expectedRevision":"..."}`                                              | Atomic definition-only update; never runs the rule or creates rows                                                                                                                            | `outliner.write`                                                            |
| `get_item`                  | `{"projectId":"…","itemId":"…"}`                                                                                           | Semantic item and revision                                                                                                                                                                    | read-only                                                                   |
| `get_subtree`               | `{"projectId":"…","itemId":"…","depth":3,"limit":100}`                                                                     | Ordered nodes and truncation metadata                                                                                                                                                         | read-only                                                                   |
| `get_ancestors`             | project/item IDs                                                                                                           | Root-to-target ancestors                                                                                                                                                                      | read-only                                                                   |
| `search_items`              | project ID, query, optional limit                                                                                          | Bounded text matches                                                                                                                                                                          | read-only                                                                   |
| `get_grid`, `get_calendar`  | project and view ID                                                                                                        | Lightweight configuration and revision                                                                                                                                                        | read-only                                                                   |
| `get_table`                 | `{"projectId":"…","tableId":"…","includeRecords":true,"recordLimit":25,"cursor":"…"}`                                      | Schema, provenance, revision, count, stable-ID records, pagination; write-target `scheduleReferences` entries embed the schedule's SQL, RRULE, DTSTART, timezone, enabled state, and revision | read-only                                                                   |
| `trace_grid`                | project/grid IDs and optional `maxRows`                                                                                    | Configuration, source, execution, editability, ordering, and render stages                                                                                                                    | read-only                                                                   |
| `validate_table_schema`     | project/table IDs and proposed `schemaSql`                                                                                 | Compatibility warnings/errors and dependencies; never mutates                                                                                                                                 | read-only                                                                   |
| `validate_grid_query`       | project/grid IDs, proposed `query`, optional `resultLimit`                                                                 | Bounded sample, columns, dependencies, ordering, editability, diagnostics; never mutates                                                                                                      | read-only                                                                   |
| `list_relations`            | project ID                                                                                                                 | SQL-visible relations                                                                                                                                                                         | read-only                                                                   |
| `get_relation_schema`       | project ID and relation                                                                                                    | Columns and write capabilities                                                                                                                                                                | read-only                                                                   |
| `query_sql`                 | project ID, one SELECT, optional `maxRows`                                                                                 | Bounded rows, columns, truncation                                                                                                                                                             | read-only                                                                   |
| `write_relation`            | relation plus one structured INSERT/UPDATE/DELETE and safety fields                                                        | Apply/dry-run state and prior/new row revision                                                                                                                                                | **write; potentially destructive**                                          |
| `set_view_query`            | Grid/Calendar ID, SELECT, and safety fields                                                                                | Apply/dry-run state and prior/new query revision                                                                                                                                              | **write; non-destructive configuration mutation**                           |
| `create_table`              | Project, display `name`, one `CREATE TABLE` `schemaSql` (≤16 KiB), required operation ID, optional dry run                 | Applied/replayed flags, display/SQL name and exact schema; applied results also contain the new Table ID and its creation revision                                                            | **write; non-destructive, idempotent creation**                             |
| `create_grid`               | Project, top-level Page, exact SELECT, optional name/insertTargetTableId, operation ID, optional dry run                   | Applied/replayed flags, resolved configuration and query revision; applied results also contain Grid and placement IDs                                                                        | **write; non-destructive, idempotent creation**                             |
| `update_grid_query`         | Grid ID, exact SELECT, expected revision, and retry fields                                                                 | Before/after revisions, executable validation, and ordered sample rows                                                                                                                        | **write; non-destructive, idempotent configuration mutation**               |
| `update_grid_presentation`  | Grid ID, expected `presentationRevision`, `changes` (name/order/components/flags), required operation ID, optional dry run | Apply/dry-run state with prior/resulting presentation revisions and the saved presentation snapshot                                                                                           | **write; potentially destructive (saved settings can be replaced/cleared)** |
| `update_table_schema`       | Table ID, proposed `schemaSql`, expected revision, retry fields, `acknowledgeDestructive`                                  | Migration diff/warnings, before/after revisions; destructive diffs need acknowledgement                                                                                                       | **write; potentially destructive**                                          |
| `update_table_records`      | Table ID, expected revision, bounded `changes` array of `{recordId, values}`, retry fields                                 | Before/after revisions and per-record confirmation for the whole atomic batch                                                                                                                 | **write; potentially destructive**                                          |
| `update_table_schedule_sql` | Table ID, new `sql`, expected (Schedule) revision, retry fields                                                            | Table-centric shortcut for `update_schedule_rule`: replaces only that Table's write-target Schedule SQL; fails if the Table has none or more than one                                         | **write; non-destructive, idempotent configuration mutation**               |
| `update_kanban_card`        | Project/Kanban/source identity and read observation, one displayed output field/value, operation ID, optional dry run      | Guarded physical source-field effect, no-op, or detached preview                                                                                                                              | **write; potentially destructive**                                          |
| `move_kanban_card`          | Project/Kanban/source identity and read observation, exact string/null destination, operation ID, optional dry run         | Guarded grouping-field effect, no-op, or detached preview                                                                                                                                     | **write; potentially destructive**                                          |

Clients that assumed exactly seven read-only tools must migrate to capability discovery: call `tools/list`, select by tool name, and honor each tool's `readOnlyHint` and `destructiveHint`. Do not reject additional tools or infer permissions from list length. A read-only token can discover the catalog but calls to write tools return `forbidden`.

`create_table` creates one standalone, empty, project-owned Table and nothing else: no records, Grid, Page, or placement. Insert records with `write_relation` and add a Grid with `create_grid` using the returned `sqlName` in its SELECT. The input fields are exactly `projectId`, `name` (an empty string stays empty), `schemaSql`, `operationId`, and optional `dryRun`; any other field is rejected with `invalid_argument`. The declaration is validated by executing it in an isolated database; its catalog name becomes `sqlName`, which must not be `outline_items` or another Table's SQL name in the project (`validation_failed` with `reason: "relation_name_unavailable"`). A dry run returns the resolved metadata without `tableId` or `revision` and never creates, reserves, or consumes anything, including its operation ID. Retry a lost or failed response with the same operation ID; use a new one for different input. Outcomes are retained for five minutes after the creation settles, in the serving process only (not across a restart); a replay returns the original creation with `replayed: true`, not the Table's current state. `internal_failure` with `creationOutcome: "unknown"` and `applied: null` means publication was attempted but not confirmed: the response carries the candidate `tableId`, and a same-ID retry within the window returns the same uncertain result without creating again. Refusals before publication report `creationOutcome: "not_created"` and may be retried with the same ID. Project access is checked before replay lookup, before publication, and before disclosing an awaited result; a denied caller learns nothing about a retained outcome.

`create_grid` requires its own SELECT and destination Page, with no primary Table argument. It supports multiple Tables, `outline_items`, and constant SELECTs. Its default name is `Grid`. An optional `insertTargetTableId` expresses explicit INSERT intent and is strictly validated against current same-Project row suppliers and INSERT capabilities before publication. Omission never saves an inferred preference. Grid definitions persist their independent identity, exact SQL and settings; placements persist `yjsGridId` without `yjsTableId`. Old primary-bearing Grid/Kanban definitions and placements are unsupported and have no compatibility or migration path. Table-copy provenance and Schedule targets remain supported.

`sourceDiagnostics` on creation, `get_grid`, and `trace_grid` distinguishes actual read dependencies, proven row suppliers, execution currentness, and effective INSERT resolution. A single live supplier gives `automatic`; multiple suppliers give `selection-required` unless an eligible explicit preference gives `configured`. Empty UNION branches still count. An EXISTS-only dependency is not a supplier. Updating SQL preserves a dormant preference and reports its independent diagnostic, even when automatic insertion targets a different sole supplier. Unsupported lineage remains readable, with explicit unsupported INSERT diagnostics. Unknown execution/dependency evidence is never a proven empty source set. Browser dependency evidence matches admitted provider identity and exact schema evidence against native Project-relation visibility captured in the SELECT transaction before execution. A same-named user Table shadowed by a catalog relation is omitted from established sources: the catalog read remains successful with unknown completeness and no supplier or INSERT authority. Genuinely bound partial dependencies remain diagnostic evidence; transient native OIDs stay internal. The `outline_items` system supplier requires an explicit destination for each INSERT; no parent is inferred. Table schema/record APIs, Schedule targets, and explicit `write_relation` destinations retain their semantics.

`create_grid` appends one Grid placement to an existing top-level Page and creates its project-owned definition atomically. A dry run performs the same validation without modifying project state or consuming the operation ID; its revision predicts the applied query revision. Read the returned IDs with `get_grid`, `trace_grid`, and `get_item`. No `expectedRevision` is required for this append operation. Retries reuse the original IDs within the existing in-memory replay cache lifetime (five minutes); use a new operation ID for a different logical creation. Replay is not restart-persistent and does not compare payloads. Every call checks current project access before replay lookup, immediately before publication, and before returning an awaited result. Successful apply/replay audit entries identify `grid:<gridId>` and omit query/row payloads.

## Grid presentation editing (`update_grid_presentation`)

`get_grid` returns two independent revisions: `revision` covers only the saved SQL query text (consumed by `update_grid_query`), while `presentationRevision` (`grid-presentation-v1:<hash>`) covers the saved presentation snapshot (`presentation`: display `name`, stored `columnOrder`, per-column `components`, `showAddRowButton`, `confirmRowDelete`). A label-only edit moves `presentationRevision` and leaves `revision` unchanged; passing the query revision as `expectedPresentationRevision` fails.

A saved presentation snapshot is configuration evidence, not proof that the query executed or that a particular column currently renders. Saved settings may name exact result names absent from the current query: dormant names stay stored but render nothing until the query projects them again. The normal browser renderer consumes the same saved state after synchronization/reload: a nonempty `label` override replaces the header text (clearing restores the result name), DOM column identity and edit targets stay bound to the unchanged result names, visible order is present saved-order names followed by remaining result names in result order filtered by `shown` (empty order restores result order), explicit `text`/`number`/`checkbox`/`select`/`date` types select the matching cell renderer (`null` restores automatic selection), `showAddRowButton` controls the add-row button, and `confirmRowDelete` controls deletion confirmation. Neither flag is an authorization rule.

Target columns by exact SQL result name, never by displayed label or JSON/Yjs path. `changes` accepts only `name` (string, empty allowed), `columnOrder` (0-100 unique nonblank strings), `components` (1-100 exact result-name keys, each with one or more of `label` string|null, `type` text/number/checkbox/select/date|null, `shown` boolean), `showAddRowButton` and `confirmRowDelete` (booleans); unknown keys at any level, `hidden`, and any query/schema/record/source/placement input are rejected as a whole. Resets and defaults: `label` is trimmed and `null`/trimmed-empty clears it; `null` type restores automatic selection; `shown: true` clears `hidden` and `shown: false` sets it; `showAddRowButton: true` and `confirmRowDelete: false` restore their defaults; the supplied order replaces only the order preference while omitted fields (including other keys and per-column maps) survive untouched.

Read the current `presentationRevision` from `get_grid` immediately before writing and pass it as `expectedPresentationRevision`; a concurrent presentation (or query) change returns `stale_revision` with `currentPresentationRevision` and writes nothing — re-read, reconcile, and retry as a new intent. Table data/schema, Page/placement, and other-Grid edits do not invalidate the token. A dry run (`dryRun: true`) previews with detached `candidatePresentation` plus `wouldChange` and persists nothing (not even its operation ID); an accepted no-op apply returns `applied: false` with equal prior/resulting revisions and no document/history update. Retry a lost response with the same `operationId`; use a new one for different input. Outcomes are retained for five minutes after settlement in the serving process only (never across a restart); a replay returns the original outcome with `replayed: true`, never current state, and never overwrites a later edit or recreates a deleted Grid. Reusing a retained operation ID with different `changes`/`expectedPresentationRevision` is rejected with `invalid_argument` (`operation_id_reused`).

Japanese-label workflow (edits presentation only, never SQL):

1. Read: `get_grid` with `projectId`/`gridId`; record `presentationRevision` (for example `P0`) and the exact result names (for example `due_date`, `done`).
2. Preview: `update_grid_presentation` with `expectedPresentationRevision: P0`, `changes: {"components": {"due_date": {"label": "期限"}, "done": {"label": "完了"}}}`, a fresh `operationId`, and `dryRun: true`; confirm `wouldChange` and re-read to prove nothing changed.
3. Apply: repeat with `dryRun: false` and the same `operationId`; record the new `presentationRevision` (`P1`).
4. Re-read: `get_grid` shows `presentationRevision: P1`, Japanese headers in the normal Grid, unchanged query text, and unchanged record IDs/values.

## Limits and result interpretation

### Kanban card edits and moves

Call `query_kanban` immediately before a card mutation and copy the returned opaque `observationToken` and the card's complete `sourceRef`. `update_kanban_card` accepts exactly one currently configured title/detail output and updates its proven physical field. `move_kanban_card` updates only the grouping field and accepts only an exact lane value in the complete current projection; JSON null, an empty string, and the string `NULL` are different destinations. Neither tool accepts a display index, lane label, physical-column override, or arbitrary new move lane.

Every apply has a nonblank operation ID of at most 200 characters. Retry a lost response with the identical ID and semantic input: pending calls join, and settled effects/no-ops remain replayable in the serving process for five minutes. A reused ID with different input is rejected. A dry run performs current observation, membership, route, lane, and source-constraint checks but persists nothing and does not reserve the operation ID. Successful `applied:false` means the validated source value already matched; `applied:true` describes the confirmed source effect even if that effect causes the card to leave the query result. Re-read with `query_kanban` for current membership and a new observation.

The observation itself is process-local and valid for at most five minutes. Selected query/role/source/schema/record changes make it stale, including change-and-restoration; unrelated record fields, the Kanban name, and lane display order do not alone grant or revoke authority. Payloads are limited to 32 KiB. Table values are checked against the current PostgreSQL schema and constraints; supported `outline_items` fields use their native mapping, including string-array tags. If an effect or its persistence cannot be established, the tool reports an error with `applied:null`; do not retry under a new ID until the source has been read again.

- Subtrees: depth at most 10 and at most 500 nodes. Search: at most 100 results.
- Table record pages: default 25, maximum 100. Continue with the opaque cursor; do not parse or synthesize it.
- `update_table_records.changes`: at most 100 records and 64 KiB per call. Split a larger rewrite (for example populating a new ordering column) into several bounded calls, each re-reading `get_table`'s revision first.
- SQL, Grid validation, and trace reads are bounded. Respect `truncated`, the effective limit, continuation metadata where present, and stage-level row counts; a returned page is not proof that no more data exists.
- Queries must be one read-only `SELECT`/`WITH` statement. Writes are structured operations, not arbitrary SQL.
- Query and schema text, write payloads/batches, IDs, URLs, and cursors are validated and size-limited. Split legitimate large work into bounded calls; never retry a `size_limit` unchanged.
- Ordering without SQL `ORDER BY` is incidental, not a stable guarantee. Reserved identifiers must be quoted, for example `ORDER BY "order"`.
- `update_table_records` writes record values only; it never reorders a Grid's displayed rows. Use `update_grid_query`/`set_view_query` with an explicit `ORDER BY` for display order.

## Safe diagnostic-to-repair workflow

1. Obtain a read-only grant first and resolve the canonical `/{project}/-/tables/{tableId}` URL.
2. Use `get_table` with bounded records, then `trace_grid`. Inspect every trace stage; an execution error or `incidental-source-order` means ordering has not been proven.
3. Use `validate_grid_query` with the corrected SELECT, such as `SELECT id, "order" FROM tasks ORDER BY "order"`. Validation is always non-mutating.
4. Reauthorize with `outliner.write` only after mutation is approved. Read the current target revision immediately before changing it.
5. For a Grid repair, call `update_grid_query` with `dryRun:true`, `expectedRevision`, and a unique stable `operationId`. It executes the exact query without rewriting it and rejects dependencies that cannot be safely materialized. Re-read the target to prove the dry run made no change.
6. Apply the identical operation with `dryRun:false`, the same expected revision, and the operation ID. Keep the operation ID for transport retries; changing it creates a distinct operation.
7. Re-read/trace and verify both the new revision and semantic outcome (for example row identities appear in the requested SQL order).

A concurrent update returns `stale_revision` and the current revision. Do not blindly retry: re-read, reconcile the proposal, dry-run it again, and use a new operation ID for the revised intent. Repeating an already-applied operation ID returns the recorded result with `replayed:true` and does not duplicate the mutation. Validation occurs before persistence; failed operations do not partially apply.

## Structured errors

Tool-level failures that reach Outliner's handler set `isError:true`; parse their JSON text rather than matching prose. It contains `code`, a safe `error`, and `requestId`, with bounded diagnostic fields where useful. The MCP SDK may reject an input that does not match the advertised JSON schema before the handler runs; that protocol-level response is plain `Input validation error` text rather than Outliner's structured JSON contract. Treat it as `invalid_argument`, correct the call from `tools/list`'s current input schema, and do not retry it unchanged.

| Code                                              | Operator action                                                                                                                                                       |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_argument`                                | Correct malformed IDs, canonical URL, cursor, SQL, or operation shape.                                                                                                |
| `forbidden`                                       | Verify project membership and that a write call has an approved `outliner.write` grant. Do not disclose whether an inaccessible entity exists.                        |
| `not_found` / resolution-specific not-found codes | Re-resolve authorized URLs and IDs.                                                                                                                                   |
| `stale_revision`                                  | Re-read, reconcile, revalidate, and retry as a new intent.                                                                                                            |
| `validation_failed`                               | Correct schema/query/write compatibility; no mutation was applied.                                                                                                    |
| `destructive_confirmation_required`               | Review the returned migration diff; retry the identical `update_table_schema` call with `acknowledgeDestructive: true` only if the column removal/retype is intended. |
| `size_limit`                                      | Reduce the bounded read or split the write.                                                                                                                           |
| `internal_failure`                                | Correlate the safe `requestId` with server logs; do not expose internal log details to the client.                                                                    |

## Audit and privacy

Every `create_table`, `create_grid`, `update_schedule_rule`, `update_table_schedule_sql`, `write_relation`, `set_view_query`, `update_grid_query`, `update_grid_presentation`, `update_table_schema`, and `update_table_records` attempt that passes the MCP SDK's input-schema check—including dry runs, handler validation failures, scope failures, and replays—writes an `mcp_audit` JSONL record. `update_grid_presentation` entries carry `entity: "grid:<gridId>"` with prior/new presentation revisions, `applied` (`null` only for an unknown outcome), and `replayed`. Table tool entries carry `entity: "table:<tableId>"`. For `create_table` and `create_grid`, schema-invalid calls also return structured `invalid_argument` errors and write a mutation audit record; other tools retain their existing schema-validation behavior. Retain transport/security logs if protocol-level rejection accounting is required. `create_table` records identify `table:<tableId>` from the result (never from input) and add `creationOutcome`; an unknown publication is recorded with `applied: null`, and a result withheld from a caller whose access was revoked after an authorized creation still records that effect. Audit entries contain the request ID, a one-way uid fingerprint, tool, project/entity identifiers, operation ID, dry-run/applied/replayed state, outcome, and prior/new revisions. They deliberately exclude bearer/refresh tokens, raw uid, authorization headers, query text, row values, and full payloads. Restrict and rotate the log like other security audit data. Use request IDs for correlation and never paste tokens into issue reports.

## Production connector smoke test

Prepare authorized project A and inaccessible project B. In A, create a Table with an integer column named `order`, records stored out of order, and a Grid whose unquoted query fails. Record only origin, date, uid fingerprint, operation ID, revisions, and pass/fail.

1. Verify OAuth/OIDC/protected-resource discovery, PKCE connection, Google-only consent, requested scope text, token refresh, and revocation.
2. With `outliner.read` only, list tools and verify annotations. Run every read/diagnostic tool against B and confirm an isolation failure with no title, IDs, counts, schema, or rows. Confirm both write tools return `forbidden`.
3. Against A, resolve its canonical Table URL, inspect bounded schema/records, and trace the broken Grid. Confirm malformed IDs/URLs, oversized limits, and non-SELECT SQL fail safely; confirm truncation metadata at a low limit.
4. Validate the corrected query containing `ORDER BY "order"`; confirm the saved query and revision did not change.
5. Reconnect with explicitly approved `outliner.write`. Dry-run `set_view_query` with the expected revision and operation ID, then re-read to prove no mutation.
6. Apply it, retry the same operation ID to confirm `replayed:true`, and trace the Grid to verify SQL ordering. Attempt the old revision to confirm `stale_revision` without rollback damage.
7. Exercise an invalid structured write and an oversized write; verify validation failure/no partial mutation. Review audit and error logs for identity/revision metadata and absence of tokens, query text, and sensitive row payloads.

The live ChatGPT/Codex connector run is a release smoke test; deterministic service, HTTP MCP, OAuth, integration, and production-protocol tests remain the regression suite.

## Schedule diagnostics and repair

Schedule list URLs use `/{project}/-/schedules`; detail URLs use `/{project}/-/schedules/{ruleId}`. `list_schedules` pages at most 100 stable-ID rules and can filter a Table reference as `write-target`, `sql-reference`, or `any`. A Table is only referenced by a Schedule—it does not own the project-level rule. `get_table.scheduleReferences` is bounded to 25 entries; continue with `list_schedules` for the authoritative paged set. Each write-target entry also embeds that Schedule's `sql`, `rrule`, `dtstart`, `timezone`, `enabled`, and `revision`, so a client can read a Table's scheduled SQL from `get_table` alone.

`get_schedule.stored` is the exact persisted definition: SQL, RRULE, local-wall-clock DTSTART, IANA timezone, enabled/catch-up flags, and fields written by the scheduler. `derived` contains validator output, dependency evidence, authoritative Table revisions, and at most five computed instants. A disabled or completed rule has no next instants. For active rules, catch-up permits occurrences after the persisted last run, while non-catch-up output starts after the current instant. `execution-status` repeats only fields actually persisted; an absent field is never invented.

`validate_schedule_rule` runs field validators, loads real dependency schemas and records into isolated scratch SQL state, sets the explicit `job.occurrence`, executes the candidate, applies target constraints, and returns at most 100 candidate rows. Scratch execution never writes Yjs, records, revisions, scheduler indexes, last-run fields, undo history, or audit history. Deterministic-ID evidence is conservative: fixed IDs and IDs derived from `job.occurrence` are retry-safe; random UUIDs, sequences, omitted IDs, and unproved expressions are not. `update_schedule_rule` requires `outliner.write` and `expectedRevision`, uses that same preview path, applies only named fields atomically, and never enables or runs a rule unless explicitly requested. `operationId` makes an applied retry replay-safe. Running now remains the separate Schedule API and is never implied by an MCP update.

### Table → Schedule → recurring row example

1. Resolve `/{project}/-/tables/{tableId}`, call `get_table`, then page `list_schedules` with that Table and `write-target`.
2. Read the rule. Compare exact stored SQL and `lastRunError` with the target schema. For a numeric column named `order`, unquoted `order` is SQL syntax rather than the column; use `"order"`.
3. Preview the corrected candidate with an explicit occurrence and a small `resultLimit`. Confirm candidate rows and deterministic IDs, then reread the Table and Schedule to prove their records, revisions, enabled state, and last-run state did not change.
4. After explicit write approval, call `update_schedule_rule` with only `sql`, the preview's Schedule revision, and an operation ID. Reread and verify the new revision. No task exists until the scheduler fires or a separately authorized run-now request executes.
5. Audit records contain fingerprints, IDs, outcomes, and revisions but redact SQL, row values, credentials, and raw user identity. A stale revision must be reread and revalidated rather than overwritten.

When the correction is scoped to one Table's own SQL, `update_table_schedule_sql` collapses steps 1, 2, and 4 above into a Table-centric call: read the SQL and revision straight from `get_table.scheduleReferences`, then call `update_table_schedule_sql` with `projectId`, `tableId`, the corrected `sql`, and that same expected revision. It fails explicitly—rather than guessing—when the Table has no write-target Schedule or more than one; use `update_schedule_rule` with an explicit `ruleId` in that ambiguous case.

### Current Grid evidence and disclosure

A successful SELECT can have unknown dependencies: for example, an unqualified
`pg_class` read can resolve in PostgreSQL without an admitted Project provider.
The result remains readable, but its partial source evidence grants no row-write
or INSERT authority. Constant queries can instead have proven empty dependencies;
JOIN/aggregate reads can have proven dependencies while write lineage is unsupported.

Public source relations contain only `kind`, `id`, and `sqlName` at every nested
location. Exact schema revisions remain internal authority evidence. Diagnostics
retain 100-entry limits and counts; prose and unverified source claims are limited
to 512 characters with an explicit `[truncated]` marker.

Grid creation, query validation, and query updates reauthorize disclosure after
all asynchronous cleanup, for successful results and diagnostic failures alike.
Query-update retries authorize before replay lookup. A known accepted mutation
remains replayable when release fails; withheld results retain truthful effect
metadata only in the internal audit record.

### Kanban discovery and reads

Remote clients can call `list_kanbans`, `get_kanban`, and `query_kanban` with an
authorized `projectId`. Listing never runs saved SQL. Metadata reads return the
exact saved settings and direct outline placements even when a query is incomplete
or invalid; `placementId` is the stable tree occurrence while `itemId` remains the
outline item's public ID. Canonical `/{project}/-/kanbans` and
`/{project}/-/kanbans/{kanbanId}` URLs resolve to the same stable identities.

Query results preserve typed lane keys, complete lane counts, SQL order, duplicate
occurrences, and proven `sourceRef` values. `cardOffset` and `maxCards` select a
transport range after the complete projection; every call is a new current
observation, not a continuation snapshot. Intervening edits can therefore shift a
later range. A later authorized mutation must use the source references and opaque
observation token returned by the exact read it acts on; a token is evidence of
what was observed, not write authorization. If current guard evidence cannot be
retained, read data remains available with an explicit unavailable mutation
observation instead of an unguarded write path.

### Kanban definition creation and updates

Clients with `outliner.write` can create an independent definition with
`create_kanban`, or apply an exact partial settings patch with `update_kanban`.
Creation does not create source records, Tables, Pages, or placements. Saving is
also deliberately separate from query evaluation: incomplete settings and invalid
or currently unavailable SQL can be stored, and mutation responses therefore carry
`projection.evaluated: false`. Call `query_kanban` separately to learn whether the
current definition is usable.

An update needs the opaque `observationToken` issued by `get_kanban`. Only supplied
settings are guarded and changed, so an unrelated concurrent setting survives;
same-setting changes, including change-away-and-back, require a fresh read. Dry runs
do not reserve an identity or operation ID. Applied and accepted no-op outcomes are
replayable for five minutes in the serving process, but a replay is the original
receipt rather than a current settings read. Use `get_kanban` for current retained
settings and a new observation before a later edit.

# Notification callback boundary

The server notification adapter sends exact, caller-authorized bytes directly through Node HTTPS. It accepts only public IPv4 destinations on HTTPS port 443, pins the single DNS result set to the TLS connection, verifies the original DNS name and connected peer, and never follows redirects or uses an ambient proxy. IPv6-only callback destinations are not supported by this initial adapter.

MCP event callbacks use Standard Webhooks signatures over the bytes that are ultimately written. Callback enrollment can use the signed, unpredictable challenge exchange, but a successful challenge proves only control of that endpoint at that attempt. A 2xx response means receiver acceptance—not browser display, user action, ChatGPT execution, or exactly-once processing. Each call is one bounded attempt; ambiguous response loss remains unknown and is not automatically retried or stored.

## Account-wide Events notifications

When private SQLite persistence, `NOTIFICATION_CREDENTIAL_KEY`, the saved-view
observer, and the safe HTTPS sender are available, `/mcp` advertises Events.
There is exactly one event, `outliner.changed`, with strict empty arguments `{}`.
One verified callback serves an authenticated user's account across all authorized
projects and OAuth clients. A different live callback or client identity receives
an explicit `conflict`; remove the old tuple before choosing another destination.
Other users have independent routes.

`events/list` accepts bounded protocol `_meta` and no replay cursor (only absent
or `null`). `events/subscribe` accepts:

```json
{
    "name": "outliner.changed",
    "arguments": {},
    "delivery": {
        "mode": "webhook",
        "url": "https://receiver.example/callback",
        "secret": "whsec_<receiver-generated signing secret>"
    },
    "ttlMs": 3600000,
    "cursor": null
}
```

The receiver must echo the random `challenge` from a signed
`{"type":"verification","challenge":"…"}` request in a successful JSON response.
Registration succeeds only after that verification and an atomic durable commit.
The response contains `id`, ISO timestamp `refreshBefore`, `cursor: null`, and
`truncated: false`. The actual deadline never exceeds the verified JWT expiry or
the requested positive integer TTL. Omitted TTL defaults to at most one hour.
Renew through another authenticated `events/subscribe` with the same tuple; every
renewal verifies callback control again. A failed renewal preserves an otherwise
valid old lease. No OAuth access/refresh tokens are stored for background sends.
This lease does not claim instant knowledge of an external ChatGPT disconnect.

`events/unsubscribe` accepts the same `name`, empty `arguments`, and
`delivery: {mode:"webhook",url:…}` without a secret. It is idempotent for the
current owner's exact tuple. It clears route credentials, fences in-flight
verification, and stops HTTP bodies that have not started. Notification rules
are retained. Stale tuples and other users cannot remove a replacement route.

Choose objects and explicit display contexts with `update_notification_settings`.
Adding projects, changing selections or contexts, and changing MCP/mobile channel
flags do not require another Events subscription. Settings edits themselves do
not create result-change events. Initial observation and restart establish silent
baselines; late registration does not replay previously dropped changes.

Events contain only event identity/name/timestamp, `cursor: null`, stable
project/object/rule identifiers, observation time, semantic display-diff counts,
up to three paired old/new display samples, explicit truncation flags, and the
authorized same-context deep link. Each display value is at most 120 Unicode
code points. Counts describe changed displayed positions and labels, rather than
claiming source-row insert/update/delete identities. Samples are reduced first
to keep the serialized envelope within 16 KiB; an oversized mandatory identity or
link causes an unsent local failure. Raw rows, hidden fields, queries, Yjs updates,
credentials, and instructions are excluded.

Each offered change gets at most one bounded HTTP attempt, with no retry, queue,
outbox, replay cursor, or durable delivery history. The exact prepared change is
revalidated after connection establishment and checked synchronously alongside
the captured lease generation immediately before the first body write. A changed
A-to-B candidate is discarded/deferred; the observer prepares A-to-C separately.
A 2xx means receiver acceptance only; response loss after possible transmission
remains unknown. A definitive 410 disables only the matching lease generation.
Neither outcome establishes that ChatGPT started/completed an agent run or that
a user acknowledged the notification.

`get_notification_delivery_status` is an authenticated read-only tool with empty
arguments. It returns only the owner's `configured`, `active`, `pending`,
`expired`, `disabled`, or `unavailable` state, optional expiry, and bounded latest
process-local attempt category (or `null`). It never returns URLs, secrets,
another user's route, or persisted history. After restart, latest evidence is
absent, never invented success.

The optional server key is canonical base64 encoding of 32 random bytes, used
only for AES-256-GCM notification credential encryption with authenticated record
context. Configure it through the server environment, separately from OAuth
signing keys. Missing/invalid keys, corrupt encrypted credentials, and unavailable
storage fail closed without a plaintext fallback. Expiry removes encrypted
credentials even when no new view changes arrive. Shutdown aborts transient
network work and detaches the observer adapter.

Local regression coverage uses real JWT verification, SQLite, mounted MCP
protocol handlers, live Hocuspocus/PGlite saved views, and a controlled DNS/TLS/HTTP
boundary. These tests do not send production callbacks or prove live ChatGPT
execution. The pinned Agent Table source was not present in this worktree; exact
reference interoperability remains an external validation gate.
