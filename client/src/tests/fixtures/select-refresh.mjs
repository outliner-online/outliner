// Browser-only instrumentation. Delay delivery after PostgreSQL has produced real rows.
import { goto } from "$app/navigation";
import { PGlite } from "@electric-sql/pglite";
import * as Y from "yjs";
import { userManager } from "../../auth/UserManager";
import { createCalendar, updateCalendar } from "../../services/calendar/calendarService";
import { createGrid, getGridHandles, setGridQuery } from "../../services/yjstable/gridDocs";
import { appendGridPlacement } from "../../services/yjstable/gridPlacement";
import { bindItemToGrid } from "../../services/yjstable/itemBinding";
import { createKanban, updateKanban } from "../../services/yjstable/kanbanDocs";
import { addRecord, createTable, getTableHandles, getTableRegistry } from "../../services/yjstable/tableDocs";
import { store } from "../../stores/store.svelte";

const sql = label => `SELECT 'row' AS id, 'refresh-${label}-' || extract(epoch FROM clock_timestamp())::text AS title,
    'open' AS lane, CURRENT_DATE + INTERVAL '12 hours' AS start_at, false AS all_day`;
const calendarColumns = "id, 'outline_items' AS source_kind, id AS source_id, start_at, all_day, duration";
const sourceQuery = (kind, key, label) => `SELECT ${kind === "calendar" ? calendarColumns : "id, text, page_id"},
    'refresh-${label}' AS title FROM ${kind === "kanban" ? "refresh_cards" : "outline_items"} WHERE id = '${key}'`;
let change;
const probe = globalThis.refreshProbe = {
    runs: [],
    writes: 0,
    goto,
    seed(kind, embedded, writable = false, queryOverride, calendarSettings) {
        const project = store.project;
        const doc = project.ydoc;
        const author = userManager.auth.currentUser.uid;
        // Only dated items are projected by the production outline_items relation.
        if (writable && !queryOverride) store.currentPage.items.at(0).due = new Date().toISOString();
        const query = queryOverride ?? (!writable ? sql("initial") : kind === "calendar"
            ? `SELECT 'refresh-writable' AS title, 'outline_items' AS source_kind, id AS source_id,
                CURRENT_DATE + INTERVAL '12 hours' AS start_at, false AS all_day FROM outline_items WHERE text = 'Source'`
            : "SELECT id, text, page_id, 'refresh-writable' AS title FROM outline_items WHERE text = 'Source'");
        let id;
        if (kind === "grid") {
            id = createGrid(doc, { name: "Clock", query });
            change = query => setGridQuery(getGridHandles(doc, id), query);
            if (embedded) this.item = appendGridPlacement(doc, store.currentPage.id, id, author);
        } else if (kind === "kanban") {
            id = createKanban(doc, {
                name: "Clock",
                query,
                groupField: writable ? "page_id" : "lane",
                titleField: writable ? "text" : "title",
            });
            change = query => updateKanban(doc, id, { query });
        } else {
            id = createCalendar(project, {
                name: "Clock",
                query,
                roleStart: "start_at",
                roleTitle: "title",
                roleAllDay: "all_day",
                ...(queryOverride
                    ? { viewType: "day", timezone: "UTC", roleDuration: "duration" }
                    : { viewType: "week" }),
                ...calendarSettings,
            });
            change = query => updateCalendar(project, id, { query });
        }
        if (embedded && kind !== "grid") {
            const item = store.currentPage.items.addNode(author);
            this.item = item;
            item.componentType = kind;
            if (kind === "calendar") item.calendarId = id;
            else item.kanbanId = id;
        }
        this.entry = doc.getMap({ grid: "yjsGrids", kanban: "yjsKanbans", calendar: "calendars" }[kind]).get(id);
        doc.on("update", () => this.writes++);
        return id;
    },
    dateSources() {
        const old = store.currentPage.items.at(0);
        const current = store.currentPage.items.at(1);
        const day = new Date().toISOString().slice(0, 10);
        old.start = `${day}T10:00:00.000Z`;
        current.start = `${day}T12:00:00.000Z`;
        old.duration = current.duration = "PT40M";
        this.sources = [old, current];
        return [old.key, current.key];
    },
    kanbanSources() {
        // The card editor validates writes against its Table provider's physical schema.
        const projectDoc = store.project.ydoc;
        const tableId = createTable(projectDoc, "Refresh cards", "refresh_cards", ({ schemaText }) => {
            schemaText.insert(0, `CREATE TABLE refresh_cards (
                id TEXT PRIMARY KEY, text TEXT NOT NULL, page_id TEXT NOT NULL, start TEXT, duration TEXT
            )`);
        });
        const table = getTableHandles(projectDoc, tableId);
        const day = new Date().toISOString().slice(0, 10);
        const ids = [["Source A", "10", "open"], ["Source B", "12", "done"]].map(([text, hour, lane]) =>
            addRecord(table, { text, page_id: lane, start: `${day}T${hour}:00:00.000Z`, duration: "PT40M" })
        );
        this.sourceTable = { tableId, ids };
        table.doc.on("update", () => this.writes++);
        return ids;
    },
    seedWritableSwitch(kind, embedded) {
        const [old, current] = kind === "kanban" ? this.kanbanSources() : this.dateSources();
        const id = this.seed(kind, embedded, true, sourceQuery(kind, old, "original"));
        this.switchWritable = () => change(sourceQuery(kind, current, "current"));
        return { id, old, current };
    },
    seedExpiringCalendar() {
        const [old, current] = this.dateSources();
        const cutoff = new Date(Date.now() + 60000).toISOString();
        const query = `SELECT ${calendarColumns},
            CASE WHEN id = '${old}' THEN 'refresh-original' ELSE 'refresh-current' END AS title
            FROM outline_items WHERE id = '${current}' OR (id = '${old}' AND clock_timestamp() < TIMESTAMPTZ '${cutoff}')`;
        const id = this.seed("calendar", true, true, query);
        return { id, old, current };
    },
    seedCalendarLaneDrag() {
        const [old, current] = this.dateSources();
        this.sources[0].tags = ["open"];
        this.sources[1].tags = ["done"];
        const query = label =>
            `SELECT ${calendarColumns}, tags, 'refresh-${label}-' || text AS title FROM outline_items`;
        this.seed("calendar", true, true, query("original"), { groupAxes: ["tags"] });
        this.switchLaneQuery = () => change(query("current"));
        return { old, current };
    },
    seedCalendarRollup() {
        const [old, current] = this.dateSources();
        const children = this.sources.map((item, index) => {
            const child = item.items.addNode(userManager.auth.currentUser.uid);
            child.text = `Child ${index}`;
            child.start = new Date(Date.parse(item.start) + 3600000).toISOString();
            child.duration = "P1D";
            return child;
        });
        this.sources.push(...children);
        const expiring = children[0].key;
        const cutoff = new Date(Date.now() + 60000).toISOString();
        this.seed("calendar", true, true, `SELECT ${calendarColumns}, parent_id, 'refresh-' || text AS title
            FROM outline_items WHERE id <> '${expiring}' OR clock_timestamp() < TIMESTAMPTZ '${cutoff}'`, {
            viewType: "gantt",
            ganttScale: "day",
        });
        return { old, current, expiring };
    },
    sourceState() {
        const projectDoc = store.project.ydoc;
        const snapshot = {
            doc: Array.from(Y.encodeStateAsUpdate(projectDoc)),
            writes: this.writes,
        };
        if (this.sourceTable) {
            const { tableId, ids } = this.sourceTable;
            const doc = getTableRegistry(projectDoc).get(tableId)?.get("doc");
            if (!(doc instanceof Y.Doc)) throw new Error("The refresh source Table is unavailable");
            return {
                ...snapshot,
                tableDoc: Array.from(Y.encodeStateAsUpdate(doc)),
                sources: ids.map(id => doc.getMap("data").get(id).toJSON()),
            };
        }
        return {
            ...snapshot,
            sources: this.sources.map(item => ({
                text: item.text.toString(),
                start: item.start,
                duration: item.duration,
                tags: item.tags,
            })),
        };
    },
    placeGrid(id) {
        appendGridPlacement(store.project.ydoc, store.currentPage.id, id, userManager.auth.currentUser.uid);
    },
    replace(kind) {
        const id = this.seed(kind, false);
        if (kind === "grid") bindItemToGrid(this.item, id);
        else if (kind === "calendar") this.item.calendarId = id;
        else this.item.kanbanId = id;
    },
    switch(label) {
        change(sql(label));
    },
    hidden(value) {
        Object.defineProperty(document, "hidden", { configurable: true, value });
        document.dispatchEvent(new Event("visibilitychange"));
    },
};
const query = PGlite.prototype.query;
PGlite.prototype.query = async function(statement, ...args) {
    const result = await query.call(this, statement, ...args);
    const title = result.rows[0]?.title;
    if (typeof title === "string" && title.startsWith("refresh-")) {
        probe.runs.push(title);
        if (probe.hold) {
            probe.hold = false;
            await new Promise(resolve => probe.release = resolve);
            probe.release = undefined;
        }
        if (probe.fail) {
            probe.fail = false;
            throw new Error("Refresh delivery refused");
        }
    }
    return result;
};
