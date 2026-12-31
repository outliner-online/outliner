// Browser-only instrumentation. Delay delivery after PostgreSQL has produced real rows.
import { goto } from "$app/navigation";
import { PGlite } from "@electric-sql/pglite";
import { userManager } from "../../auth/UserManager";
import { createCalendar, updateCalendar } from "../../services/calendar/calendarService";
import { createGrid, getGridHandles, setGridQuery } from "../../services/yjstable/gridDocs";
import { appendGridPlacement } from "../../services/yjstable/gridPlacement";
import { bindItemToGrid } from "../../services/yjstable/itemBinding";
import { createKanban, updateKanban } from "../../services/yjstable/kanbanDocs";
import { store } from "../../stores/store.svelte";

const sql = label => `SELECT 'row' AS id, 'refresh-${label}-' || extract(epoch FROM clock_timestamp())::text AS title,
    'open' AS lane, CURRENT_DATE + INTERVAL '12 hours' AS start_at, false AS all_day`;
let change;
const probe = globalThis.refreshProbe = {
    runs: [],
    writes: 0,
    goto,
    seed(kind, embedded, writable = false) {
        const project = store.project;
        const doc = project.ydoc;
        const author = userManager.auth.currentUser.uid;
        // Only dated items are projected by the production outline_items relation.
        if (writable) store.currentPage.items.at(0).due = new Date().toISOString();
        const query = !writable ? sql("initial") : kind === "calendar"
            ? `SELECT 'refresh-writable' AS title, 'outline_items' AS source_kind, id AS source_id,
                CURRENT_DATE + INTERVAL '12 hours' AS start_at, false AS all_day FROM outline_items WHERE text = 'Source'`
            : "SELECT id, text, page_id, 'refresh-writable' AS title FROM outline_items WHERE text = 'Source'";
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
                viewType: "week",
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
