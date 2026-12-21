import { expect, type Locator, type Page, type TestInfo } from "@playwright/test";
import { openInsert } from "./pageCommands";
import { SeedClient } from "./seedClient";
import { SqlEditorHelper } from "./sqlEditorHelpers";
import { TestHelpers } from "./testHelpers";

export interface ProjectFixture {
    sourceProject: string;
    sourceProjectId: string;
    sourcePage: string;
    destinationProject: string;
    destinationProjectId: string;
    destinationPage: string;
}

export interface GridTableState {
    id: string;
    name: string;
    sqlName: string;
    guid: string;
    schema: string;
    dataSize: number;
    /** Data Storage as plain values: record id -> column -> value. */
    data: Record<string, Record<string, unknown>>;
}

export interface GridProjectState {
    guid: string;
    tables: GridTableState[];
    grids: {
        id: string;
        name: string;
        query: string;
        components: Record<string, unknown>;
        columnOrder: string[];
        showAddRowButton: boolean;
        confirmRowDelete: boolean;
        insertTargetTableId?: string;
        hasPrimaryMetadata: boolean;
    }[];
    placements: { id: string; gridId: string; hasPrimaryMetadata: boolean; }[];
    hostGridIds: string[];
}

/**
 * Creates two separate projects (source and destination) with their own pages,
 * registers both as accessible to the signed-in test user. The seed API creates
 * their canonical resource-side descriptors and titles.
 */
export async function seedCrossProjectFixture(page: Page, testInfo: TestInfo): Promise<ProjectFixture> {
    const suffix = `${testInfo.workerIndex}-${Date.now()}`;
    const sourceProject = `Grid Source ${suffix}`;
    const sourcePage = `Source Page ${suffix}`;
    const destinationProject = `Grid Destination ${suffix}`;
    const destinationPage = `Destination Page ${suffix}`;
    await TestHelpers.seedProjectAndNavigateForProject(page, testInfo, ["Source anchor", "Source tail"], undefined, {
        projectName: sourceProject,
        pageName: sourcePage,
    });
    await TestHelpers.seedProjectDataOnly(page, testInfo, ["Destination anchor"], {
        projectName: destinationProject,
        pageName: destinationPage,
    });

    const sourceProjectId = SeedClient.stableIdFromTitle(sourceProject);
    const destinationProjectId = SeedClient.stableIdFromTitle(destinationProject);
    await TestHelpers.setAccessibleProjects(page, [sourceProjectId, destinationProjectId]);

    return {
        sourceProject,
        sourceProjectId,
        sourcePage,
        destinationProject,
        destinationProjectId,
        destinationPage,
    };
}

/**
 * Return to the home page with Svelte-managed navigation.
 *
 * Page views carry no breadcrumb any more (HDR-6a4c2f1e): the global toolbar
 * names the project and links to its page list, and the project page is where
 * the "Home" breadcrumb still lives. From a page view that is one hop further
 * than it used to be.
 */
export async function goHome(page: Page): Promise<void> {
    // A failed project-selector attempt already leaves us on Home. Home has
    // neither the page toolbar project link nor a breadcrumb to click.
    if (await page.getByTestId("home-page").isVisible()) return;
    const homeLink = page.locator('nav a:has-text("Home")');
    if (await homeLink.count() === 0) {
        const projectLink = page.getByTestId("toolbar-project-name");
        await expect(projectLink).toBeVisible({ timeout: 15000 });
        await projectLink.click({ timeout: 5000 });
        await expect(homeLink.first()).toBeVisible({ timeout: 15000 });
    }
    await homeLink.first().click({ timeout: 5000 });
    await expect(page.getByTestId("home-page")).toBeVisible({ timeout: 15000 });
}

const PROJECT_SELECTION_ATTEMPTS = 3;
const PROJECT_SELECTION_TIMEOUT = 5000;

async function projectSelectorState(page: Page): Promise<string> {
    return await page.evaluate(() => {
        const select = document.querySelector("select.project-select") as HTMLSelectElement | null;
        if (!select) return "unavailable (selector not found)";
        return JSON.stringify({
            disabled: select.disabled,
            value: select.value,
            options: Array.from(select.options, option => ({ value: option.value, text: option.text })),
        });
    }).catch(error => `unavailable (${error instanceof Error ? error.message : String(error)})`);
}

/**
 * Navigate via Home -> project selector -> page link, all Svelte-managed.
 * Re-asserts both fixture projects as accessible right before selecting: the
 * emulator-backed test user is shared across parallel workers/tests, so a
 * concurrent test's own `setAccessibleProjects` call can otherwise clobber
 * this fixture's list between an earlier navigation and this one.
 */
export async function openProjectPage(
    page: Page,
    fixture: ProjectFixture,
    target: "source" | "destination",
): Promise<void> {
    const projectId = target === "source" ? fixture.sourceProjectId : fixture.destinationProjectId;
    const project = target === "source" ? fixture.sourceProject : fixture.destinationProject;
    const pageName = target === "source" ? fixture.sourcePage : fixture.destinationPage;

    const selectionErrors: string[] = [];
    for (let attempt = 1; attempt <= PROJECT_SELECTION_ATTEMPTS; attempt++) {
        try {
            await goHome(page);
            await TestHelpers.setAccessibleProjects(page, [fixture.sourceProjectId, fixture.destinationProjectId]);
            // A repeat visit to a project already opened earlier in this test can hit
            // yjsService's "Test Project" fallback title (createClient()'s default
            // when window.__CURRENT_PROJECT_TITLE__ is stale/unset) instead of
            // resolving the real title. Pre-seed the same global the app's own
            // createNewProject flow sets for this purpose so the fallback (if hit)
            // resolves to the correct title regardless of its root cause.
            await page.evaluate(title => {
                (globalThis as any).__CURRENT_PROJECT_TITLE__ = title;
            }, project);

            await page.waitForFunction(
                (val) => {
                    const sel = document.querySelector("select.project-select") as HTMLSelectElement;
                    if (!sel || sel.disabled) return false;
                    for (let i = 0; i < sel.options.length; i++) {
                        if (sel.options[i].value === val) return true;
                    }
                    return false;
                },
                projectId,
                { timeout: PROJECT_SELECTION_TIMEOUT },
            );
            await page.locator("select.project-select").selectOption(
                { value: projectId },
                { timeout: PROJECT_SELECTION_TIMEOUT },
            );
            await expect(page).toHaveURL(new RegExp(`/${encodeURIComponent(project)}$`), {
                timeout: PROJECT_SELECTION_TIMEOUT,
            });
            break;
        } catch (error) {
            const selectorState = await projectSelectorState(page);
            selectionErrors.push(
                `attempt ${attempt}: ${error instanceof Error ? error.message : String(error)}; `
                    + `url=${page.url()}; selector=${selectorState}`,
            );
            if (attempt === PROJECT_SELECTION_ATTEMPTS) {
                throw new Error(
                    `Failed to select ${target} project "${project}" (${projectId}) after `
                        + `${PROJECT_SELECTION_ATTEMPTS} bounded attempts:\n${selectionErrors.join("\n")}`,
                    { cause: error },
                );
            }
        }
    }
    await page.waitForFunction(
        expectedId =>
            (globalThis as any).__YJS_STORE__?.isConnected === true
            && (globalThis as any).__YJS_STORE__?.currentProjectId === expectedId,
        projectId,
        { timeout: 30000 },
    );
    // PageListItem renders the page title inside a nested span alongside a
    // preview/date, so its link's accessible name is not the bare title —
    // match by the href PageList.svelte builds instead (exact page match).
    // Scoped to <main> because the sidebar's own (possibly hidden) page list
    // renders a matching-href link earlier in the DOM.
    const pageLink = page.locator("main").locator(`a[href$="/${encodeURIComponent(pageName)}"]`).first();
    await expect(pageLink).toBeVisible({ timeout: 30000 });
    await pageLink.click();
    await expect(page).toHaveURL(
        new RegExp(`/${encodeURIComponent(project)}/${encodeURIComponent(pageName)}$`),
        { timeout: 30000 },
    );
    await TestHelpers.waitForOutlinerItems(page, 2, 30000);
}

/**
 * Clicks the last item (to place the cursor) then adds a Database block from
 * the toolbar. `commandPaletteStore.insert` inserts a NEW item right after
 * the clicked one and gives it componentType "yjstable", so the clicked item
 * itself is never converted — the fresh item after it becomes the Grid host.
 */
export async function createBlankGrid(page: Page, name: string, sqlName: string): Promise<void> {
    const initialTableIds = new Set((await readGridProjectState(page)).tables.map(table => table.id));
    await page.locator(".outliner-item[data-item-id]").last().click();
    await openInsert(page);
    await page.getByRole("button", { name: "Add Database", exact: true }).click();
    const panel = page.getByTestId("yjs-table-create-panel").last();
    await expect(panel).toBeVisible();
    await panel.getByTestId("yjs-table-name-input").fill(name);
    await panel.getByTestId("yjs-table-preset-select").selectOption("blank");
    await panel.getByTestId("yjs-table-sql-name-input").fill(sqlName);
    await panel.getByTestId("yjs-table-create").click();
    await expect(page.getByTestId("yjs-table-view").last()).toBeVisible({ timeout: 30000 });
    // The view can mount from the host binding one render before the project-level
    // table registry is observable. Callers immediately address the new table, so
    // wait for the durable Yjs state rather than treating DOM visibility as commit.
    await expect.poll(async () => {
        const tables = (await readGridProjectState(page)).tables;
        return tables.some(table => !initialTableIds.has(table.id) && table.name === name && table.sqlName === sqlName);
    }, { timeout: 30000 }).toBe(true);
}

/** Open the Table-owned schema editor for a Grid's stable source reference. */
export async function openGridSourceSchema(page: Page, view: Locator): Promise<Locator> {
    await view.getByTestId("yjs-grid-source-table-link").click();
    const tableView = page.getByTestId("table-entity-view");
    await expect(tableView).toBeVisible({ timeout: 30000 });
    await tableView.getByTestId("table-entity-toggle-schema").click();
    const editor = tableView.getByTestId("yjs-table-schema-editor");
    await expect(editor).toBeVisible({ timeout: 30000 });
    return editor;
}

/** Give a Grid a non-default schema/UI so structure copying is verifiable. */
export async function configureGrid(
    page: Page,
    viewIndex: number,
    schema: string,
    query: string,
    titleLabel: string,
): Promise<void> {
    const gridId = await page.getByTestId("yjs-table-view").nth(viewIndex).getAttribute("data-grid-id");
    const view = page.locator(`[data-testid="yjs-table-view"][data-grid-id="${gridId}"]`);

    const returnUrl = page.url();
    const schemaHost = await openGridSourceSchema(page, view);
    const schemaEditor = new SqlEditorHelper(schemaHost.getByTestId("yjs-table-schema-input"));
    await schemaEditor.waitForReady();
    await schemaEditor.setValue(page, schema);
    await schemaHost.getByTestId("yjs-table-schema-apply").click();
    const tableId = await page.getByTestId("table-entity-view").getAttribute("data-table-id");
    const savedSchema = () =>
        page.evaluate(id => {
            const project = (globalThis as any).__YJS_STORE__.yjsClient.getProject();
            return project.ydoc.getMap("yjsTables").get(id)?.get("doc").getText("schema").toString();
        }, tableId);
    const warning = schemaHost.getByTestId("yjs-table-schema-warning");
    // Schema analysis is asynchronous. Do not leave the Table route before
    // its real apply/confirmation boundary has settled.
    await expect.poll(async () => await savedSchema() === schema.trim() || await warning.isVisible(), {
        timeout: 30000,
    }).toBe(true);
    if (await warning.isVisible()) await schemaHost.getByTestId("yjs-table-schema-confirm").click();
    await expect.poll(savedSchema, { timeout: 30000 }).toBe(schema.trim());
    await page.goto(returnUrl);
    await expect(view).toBeVisible({ timeout: 30000 });

    if (!await view.getByTestId("yjs-table-query-input").isVisible().catch(() => false)) {
        await view.getByTestId("yjs-table-toggle-ui").click();
    }
    const queryEditor = new SqlEditorHelper(view.getByTestId("yjs-table-query-input"));
    await queryEditor.fillAndCommit(page, query);
    await expect.poll(() =>
        page.evaluate(id => {
            const project = (globalThis as any).__YJS_STORE__.yjsClient.getProject();
            return project.ydoc.getMap("yjsGrids").get(id)?.get("query");
        }, gridId)
    ).toBe(query);

    const titleInput = view.getByTestId("yjs-table-label-title");
    await expect(titleInput).toBeVisible({ timeout: 30000 });
    await titleInput.fill(titleLabel);
    await titleInput.press("Tab");
    const quantityComponent = view.getByTestId("yjs-table-component-quantity");
    if (await quantityComponent.count() > 0) await quantityComponent.selectOption("number");
    const doneVisibility = view.getByTestId("yjs-table-hidden-done");
    if (await doneVisibility.count() > 0) await doneVisibility.uncheck();
    await expect(view.getByTestId("yjs-table-grid").locator("th", { hasText: titleLabel })).toBeVisible({
        timeout: 30000,
    });
}

export async function addSourceRecord(page: Page, viewIndex: number = 0, expectedRows: number = 1): Promise<void> {
    const view = page.getByTestId("yjs-table-view").nth(viewIndex);
    await view.getByTestId("yjs-table-add-row").click();
    await expect(view.getByTestId("yjs-table-grid").locator("tbody tr")).toHaveCount(expectedRows, { timeout: 30000 });
}

/**
 * Type a value into one cell of a rendered Grid, addressed by its record id:
 * the query carries no ORDER BY, so row positions are not stable across edits.
 * A cell shows a button until it is clicked, which is what swaps in the
 * editable input (TextCell.svelte).
 */
export async function setCellValue(
    page: Page,
    viewIndex: number,
    recordId: string,
    column: string,
    value: string,
): Promise<void> {
    const cell = page.getByTestId("yjs-table-view").nth(viewIndex)
        .getByTestId("yjs-table-grid")
        .locator(`td[data-record-id="${recordId}"][data-col="${column}"]`);
    await cell.locator("button.cell-value").click();
    const input = cell.locator("textarea.cell-input");
    await expect(input).toBeVisible({ timeout: 15000 });
    await input.fill(value);
    await input.press("Enter");
    await expect(cell.locator("button.cell-value")).toHaveText(value, { timeout: 30000 });
}

/**
 * Select from the item just before the first Grid host through the last Grid
 * host (inclusive of their readable text), then copy with the real system
 * clipboard.
 */
export async function copyGridHosts(page: Page): Promise<void> {
    const hosts = page.getByTestId("yjs-table-view").locator(
        "xpath=ancestor::*[contains(concat(' ', normalize-space(@class), ' '), ' outliner-item ') and @data-item-id][1]",
    );
    const hostIds = await hosts.evaluateAll(elements => elements.map(element => element.getAttribute("data-item-id")!));
    const allIds = await page.locator(".outliner-item[data-item-id]").evaluateAll(
        elements => elements.map(element => element.getAttribute("data-item-id")!),
    );
    const indexes = hostIds.map(id => allIds.indexOf(id)).sort((a, b) => a - b);
    const startIndex = Math.max(0, indexes[0] - 1);
    const start = allIds[startIndex];
    const end = allIds[indexes[indexes.length - 1]];
    // The selection has to reach the end of the last host's own text. A Grid
    // host owns no outline text (#5015) and so renders no `.item-text` at all:
    // its only offset is 0, and the copy still takes the whole block because a
    // text-less node has no interior for a selection to stop short of.
    const endTextNode = page.locator(`.outliner-item[data-item-id="${end}"] .item-text`);
    const endOffset = await endTextNode.count() > 0
        ? (await endTextNode.textContent())?.length ?? 0
        : 0;
    await page.locator("textarea.global-textarea").focus();
    await page.evaluate(({ startId, endId, endOffset }) => {
        // eslint-disable-next-line no-restricted-globals
        const editor = (window as any).editorOverlayStore;
        editor.clearSelections();
        editor.setSelection({ startItemId: startId, startOffset: 0, endItemId: endId, endOffset, userId: "local" });
    }, { startId: start, endId: end, endOffset });
    await page.keyboard.press("Control+c");
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()), { timeout: 15000 })
        .not.toBe("");
}

/**
 * Click an item and retry until the cursor is actually active (see #10 in the
 * E2E debugging guide), then explicitly focus the hidden global textarea.
 * Native clipboard events (Ctrl+V) only fire once that element truly has DOM
 * focus, which a bare item click does not always guarantee right after an
 * SPA navigation — the same reason `copyGridHosts` focuses it before Ctrl+C.
 */
export async function clickItemAndWaitForCursor(page: Page, locator: ReturnType<Page["locator"]>): Promise<void> {
    const deadline = Date.now() + 20000;
    for (;;) {
        await locator.click();
        if (await TestHelpers.waitForCursorVisible(page, 5000)) break;
        if (Date.now() > deadline) throw new Error("Cursor never became active after clicking the target item");
    }
    await page.locator("textarea.global-textarea").focus();
}

export async function pasteAtAnchor(page: Page, expectedViews: number): Promise<void> {
    await clickItemAndWaitForCursor(page, page.locator(".outliner-item[data-item-id]").nth(1).locator(".item-content"));
    await page.keyboard.press("Control+v");
    await expect(page.getByTestId("yjs-table-view")).toHaveCount(expectedViews, { timeout: 60000 });
}

/** Open Paste Special at a stable outline anchor using the trusted keyboard shortcut. */
export async function openPasteSpecialAtAnchor(page: Page): Promise<void> {
    await clickItemAndWaitForCursor(page, page.locator(".outliner-item[data-item-id]").nth(1).locator(".item-content"));
    await page.keyboard.press("Control+Shift+v");
    await expect(page.getByTestId("paste-special-dialog")).toBeVisible({ timeout: 15000 });
}

/** Read the current project's table registry and Grid host bindings straight from Yjs. */
export async function readGridProjectState(page: Page): Promise<GridProjectState> {
    return page.evaluate(() => {
        // eslint-disable-next-line no-restricted-globals
        const client = (window as any).__YJS_STORE__?.yjsClient;
        const project = client?.getProject();
        if (!project?.ydoc) throw new Error("Current Yjs project is unavailable");
        const grids: GridProjectState["grids"] = [];
        project.ydoc.getMap("yjsGrids").forEach((grid: any, id: string) => {
            const order = grid.get("columnOrder");
            grids.push({
                id,
                name: String(grid.get("name") ?? ""),
                query: String(grid.get("query") ?? ""),
                components: grid.get("components")?.toJSON?.() ?? {},
                columnOrder: Array.isArray(order) ? order : order?.toArray?.() ?? [],
                showAddRowButton: grid.get("showAddRowButton") !== false,
                confirmRowDelete: grid.get("confirmRowDelete") === true,
                insertTargetTableId: grid.get("insertTargetTableId"),
                hasPrimaryMetadata: grid.has("sourceTableId"),
            });
        });
        const tables: GridTableState[] = [];
        project.ydoc.getMap("yjsTables").forEach((entry: any, id: string) => {
            const doc = entry.get("doc");
            tables.push({
                id,
                name: String(entry.get("name") ?? ""),
                sqlName: String(entry.get("sqlName") ?? ""),
                guid: String(doc.guid),
                schema: doc.getText("schema").toString(),
                dataSize: doc.getMap("data").size,
                data: doc.getMap("data").toJSON(),
            });
        });
        const placements: GridProjectState["placements"] = [];
        const walk = (items: any) => {
            for (let i = 0; i < items.length; i++) {
                const item = items.at(i);
                if (item?.componentType === "yjstable") {
                    const value = item.tree.getNodeValueFromKey(item.key);
                    placements.push({
                        id: item.id,
                        gridId: String(value.get("yjsGridId") ?? ""),
                        hasPrimaryMetadata: value.has("yjsTableId"),
                    });
                }
                if (item?.items) walk(item.items);
            }
        };
        walk(project.items);
        return {
            guid: project.ydoc.guid,
            tables,
            grids,
            placements,
            hostGridIds: placements.map(placement => placement.gridId),
        };
    });
}
