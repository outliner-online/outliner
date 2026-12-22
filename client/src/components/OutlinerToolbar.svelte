<script lang="ts">
    import { preventEditorBlur, restoreEditorFocus } from "../lib/editorFocus";
    import { projectGraphRoute } from "../lib/managementPaths";
    import { commandPaletteStore } from "../stores/CommandPaletteStore.svelte";
    import { store } from "../stores/store.svelte";
    import { projectPageDiffRoute, projectPageScheduleRoute } from "../lib/publicProject";
    import { isOnPrem } from "../lib/deployment";

    import type { PageActions } from "./pageActions";

    interface Props {
        pageActions?: PageActions;
        mode: "desktop" | "mobile";
        // Desktop toolbar props
        projectName?: string;
        pageName?: string;
        onAddItem?: () => void;
        onFileSelect?: (event: Event) => void;
        // Mobile action toolbar props
        mobileToolbarBottomOffset?: number;
        onIndent?: () => void;
        onOutdent?: () => void;
        onInsertAbove?: () => void;
        onInsertBelow?: () => void;
        onNewChild?: () => void;
        onInsertSiblingBelow?: () => void;
        onDelete?: () => void;
        onVote?: () => void;
        onUndo?: () => void;
        onRedo?: () => void;
        canUndo?: boolean;
        canRedo?: boolean;
    }

    let {
        pageActions,
        mode,
        projectName = "",
        pageName = "",
        onAddItem,
        onFileSelect,
        mobileToolbarBottomOffset = 0,
        onIndent,
        onOutdent,
        onInsertAbove,
        onInsertBelow,
        onNewChild,
        onInsertSiblingBelow,
        onDelete,
        onVote,
        onUndo,
        onRedo,
        canUndo = false,
        canRedo = false,
    }: Props = $props();

    // File input used by the "Add Image" action. Kept local to this component
    // since both the button that triggers the click and the input element itself
    // live in this component's markup now.
    let fileInput: HTMLInputElement | null = $state(null);
    let showA11yHelp = $state(false);
    let a11yDialog: HTMLDialogElement | undefined = $state();

    $effect(() => {
        if (a11yDialog) {
            if (showA11yHelp) {
                if (!a11yDialog.open && typeof HTMLDialogElement.prototype.showModal === 'function') {
                    a11yDialog.showModal();
                }
            } else {
                if (a11yDialog.open && typeof a11yDialog.close === 'function') {
                    a11yDialog.close();
                }
            }
        }
    });

    function handleDialogBackdropClick(event: MouseEvent) {
        if (event.target === a11yDialog) {
            showA11yHelp = false;
        }
    }

    let menu = $state<"insert" | "tools">();
    let insertButton = $state<HTMLButtonElement>();
    let toolsButton = $state<HTMLButtonElement>();
    const launcher = $derived(menu === "insert" ? insertButton : toolsButton);

    function toggleMenu(name: "insert" | "tools") {
        menu = menu === name ? undefined : name;
    }

    function dismissOutside(event: Event) {
        const target = event.target;
        if (!menu || !(target instanceof Element) || launcher?.closest(".disclosure")?.contains(target)) return;
        // Suppress the follow-up mousedown that would clear the saved range on blank tree space.
        if (event instanceof PointerEvent && event.button === 0 && target.closest(".outliner")
            && !target.closest(".outliner-item, .outliner-toolbar")) {
            event.preventDefault();
        }
        menu = undefined;
    }

    function handleKeys(event: KeyboardEvent) {
        if (!menu || event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        const button = launcher;
        menu = undefined;
        button?.focus();
    }

    let mobileActiveIndex = $state(0);

    let effectiveActiveIndex = $derived.by(() => {
        const disabledStates = [
            !canUndo,
            !canRedo,
            false, false, false, false, false, false, false, false
        ];

        if (!disabledStates[mobileActiveIndex]) {
            return mobileActiveIndex;
        }

        const firstEnabled = disabledStates.findIndex(disabled => !disabled);
        return firstEnabled !== -1 ? firstEnabled : 0;
    });

    function triggerFileSelect() {
        if (fileInput) {
            fileInput.click();
        }
    }

    function handleFileInputChange(event: Event) {
        onFileSelect?.(event);
    }

    function handleMobileToolbarKeydown(e: KeyboardEvent) {
        if (mode !== "mobile") return;
        if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(e.key)) return;

        const container = e.currentTarget as HTMLElement;
        const buttons = Array.from(container.querySelectorAll('.mobile-toolbar-btn:not(:disabled)')) as HTMLButtonElement[];
        if (buttons.length === 0) return;

        const currentActiveBtn = container.querySelector('.mobile-toolbar-btn[tabindex="0"]') as HTMLButtonElement | null;
        let currentIndex = currentActiveBtn ? buttons.indexOf(currentActiveBtn) : 0;
        if (currentIndex === -1) currentIndex = 0;

        let nextIndex = currentIndex;

        if (e.key === "ArrowRight") {
            nextIndex = (currentIndex + 1) % buttons.length;
        } else if (e.key === "ArrowLeft") {
            nextIndex = (currentIndex - 1 + buttons.length) % buttons.length;
        } else if (e.key === "Home") {
            nextIndex = 0;
        } else if (e.key === "End") {
            nextIndex = buttons.length - 1;
        }

        e.preventDefault();
        buttons[nextIndex].focus();
    }
</script>

<svelte:window onpointerdown={dismissOutside} onfocusin={dismissOutside} onkeydown={handleKeys} />

{#if mode === "desktop"}
    <div class={pageActions ? "outliner-toolbar" : "toolbar"}
        role="group" aria-label="Page commands"
        data-testid={pageActions ? (pageActions.demo ? "demo-page-toolbar" : "page-toolbar") : undefined}>
        {#if !isOnPrem}
            <input type="file" accept="image/*" multiple bind:this={fileInput} onchange={handleFileInputChange} hidden />
        {/if}
        {#if pageActions}
            <div class="disclosure">
                <button type="button" aria-expanded={menu === "insert"} bind:this={insertButton} onclick={() => toggleMenu("insert")}>+ Insert</button>
                {#if menu === "insert"}
                    <div class="choices">
                        <button type="button" data-testid="add-item-button" onclick={() => { menu = undefined; onAddItem?.(); restoreEditorFocus(); }}>Add Item</button>
                        {#if !isOnPrem}
                            <button type="button" onclick={() => { menu = undefined; triggerFileSelect(); }}>Add Image</button>
                        {/if}
                        <button type="button" class="add-database-btn" disabled={!store.currentPage} onclick={() => { menu = undefined; commandPaletteStore.insert("yjstable"); }}>Add Database</button>
                    </div>
                {/if}
            </div>
            <button type="button" class="search-btn" data-testid="search-toggle-button" aria-expanded={pageActions.searching}
                onclick={pageActions.toggleSearch}>Find and Replace</button>
            <div class="disclosure">
                <button type="button" aria-expanded={menu === "tools"} bind:this={toolsButton} onclick={() => toggleMenu("tools")}>Page actions</button>
                {#if menu === "tools"}
                    <div class="choices">
                        <a href={projectGraphRoute(projectName)} data-testid="graph-view-button">Graph View</a>
                        <a href={projectPageDiffRoute(projectName, pageName)}>History / Diff</a>
                        {#if !isOnPrem && !pageActions.demo}
                            <a href={projectPageScheduleRoute(projectName, pageName)}>Schedule</a>
                        {/if}
                        <button type="button" onclick={() => { menu = undefined; showA11yHelp = true; }}>Keyboard Shortcuts</button>
                    </div>
                {/if}
            </div>
        {:else}
            <div class="actions">
                <button type="button" aria-label="Add Item" onclick={onAddItem} data-testid="add-item-button" data-keep-editor-focus onpointerdown={preventEditorBlur}>Add Item</button>
                {#if !isOnPrem}<button type="button" aria-label="Add Image" onclick={triggerFileSelect} title="Add Image" data-keep-editor-focus onpointerdown={preventEditorBlur}>Add Image</button>{/if}
                {#if projectName && pageName}
                    <a href={projectPageDiffRoute(projectName, pageName)} class="button-style">History / Diff</a>
                {/if}
                <button type="button" class="button-style" onclick={() => { showA11yHelp = true; }}>Keyboard Shortcuts</button>
            </div>
        {/if}
        <dialog class="a11y-dialog" bind:this={a11yDialog} onclose={() => showA11yHelp = false} onclick={handleDialogBackdropClick} aria-labelledby="a11y-dialog-title">
            <div class="dialog-content" role="presentation">
                <h2 id="a11y-dialog-title">Keyboard &amp; accessibility help</h2>
                <ul>
                    <li><kbd>Ctrl+Z</kbd> / <kbd>Ctrl+Shift+Z</kbd>: undo / redo (use Command on Mac)</li>
                    <li><kbd>Tab</kbd> / <kbd>Shift+Tab</kbd>: indent / outdent the current item (alternative to dragging into or out of a parent)</li>
                    <li><kbd>Alt+↑</kbd> / <kbd>Alt+↓</kbd>: move the current item (and its children) up or down among its siblings (alternative to drag-and-drop reordering)</li>
                    <li><kbd>↑</kbd> / <kbd>↓</kbd>: move the cursor between items</li>
                    <li><kbd>Enter</kbd>: add a new item below the current one</li>
                    <li><kbd>Shift+F10</kbd> or <kbd>Menu</kbd>: open context menu for per-item actions (delete, vote, comments, database). <em>Note: The tree itself is a single tab stop; navigate items with arrow keys.</em></li>
                </ul>
                <div class="dialog-actions">
                    <button type="button" class="button-style" onclick={() => showA11yHelp = false}>Close</button>
                </div>
            </div>
        </dialog>
    </div>
{:else}
    <!-- Mobile Action Toolbar (appears on mobile devices when needed) -->
    <div
        class="mobile-action-toolbar"
        data-testid="mobile-action-toolbar"
        role="toolbar"
        aria-label="Mobile Action Toolbar"
        style="bottom: {mobileToolbarBottomOffset}px"
        tabindex="-1"
        onkeydown={handleMobileToolbarKeydown}
    >
        <!-- Phone keyboards have no Ctrl, so these are the only way to reach the
             project history on mobile. They delegate to the global undo router
             via `onUndo`/`onRedo`; `data-keep-editor-focus` and the pointerdown
             guard keep the caret and the software keyboard in place. -->
        <button type="button"
            class="mobile-toolbar-btn"
            title="Undo"
            aria-label="Undo"
            data-testid="mobile-toolbar-undo"
            data-keep-editor-focus
            disabled={!canUndo}
            tabindex={effectiveActiveIndex === 0 ? 0 : -1}
            onfocusin={() => mobileActiveIndex = 0}
            onpointerdown={preventEditorBlur}
            onclick={onUndo}
        >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 14 4 9 9 4"></polyline><path d="M20 20v-7a4 4 0 0 0-4-4H4"></path></svg>
            <span class="btn-label">Undo</span>
        </button>
        <button type="button"
            class="mobile-toolbar-btn"
            title="Redo"
            aria-label="Redo"
            data-testid="mobile-toolbar-redo"
            data-keep-editor-focus
            disabled={!canRedo}
            tabindex={effectiveActiveIndex === 1 ? 0 : -1}
            onfocusin={() => mobileActiveIndex = 1}
            onpointerdown={preventEditorBlur}
            onclick={onRedo}
        >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 14 20 9 15 4"></polyline><path d="M4 20v-7a4 4 0 0 1 4-4h12"></path></svg>
            <span class="btn-label">Redo</span>
        </button>
        <button type="button"
            class="mobile-toolbar-btn"
            title="Indent"
            data-keep-editor-focus
            onpointerdown={preventEditorBlur}
            aria-label="Indent"
            tabindex={effectiveActiveIndex === 2 ? 0 : -1}
            onfocusin={() => mobileActiveIndex = 2}
            onclick={onIndent}
        >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"></line><polyline points="12 5 19 12 12 19"></polyline></svg>
            <span class="btn-label">Indent</span>
        </button>
        <button type="button"
            class="mobile-toolbar-btn"
            title="Outdent"
            data-keep-editor-focus
            onpointerdown={preventEditorBlur}
            aria-label="Outdent"
            tabindex={effectiveActiveIndex === 3 ? 0 : -1}
            onfocusin={() => mobileActiveIndex = 3}
            onclick={onOutdent}
        >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="19" y1="12" x2="5" y2="12"></line><polyline points="12 19 5 12 12 5"></polyline></svg>
            <span class="btn-label">Outdent</span>
        </button>
        <button type="button"
            class="mobile-toolbar-btn"
            title="Insert Above"
            data-keep-editor-focus
            onpointerdown={preventEditorBlur}
            aria-label="Insert Above"
            tabindex={effectiveActiveIndex === 4 ? 0 : -1}
            onfocusin={() => mobileActiveIndex = 4}
            onclick={onInsertAbove}
        >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"></line><polyline points="5 12 12 5 19 12"></polyline></svg>
            <span class="btn-label">Add Above</span>
        </button>
        <button type="button"
            class="mobile-toolbar-btn"
            title="Insert Below"
            data-keep-editor-focus
            onpointerdown={preventEditorBlur}
            aria-label="Insert Below"
            tabindex={effectiveActiveIndex === 5 ? 0 : -1}
            onfocusin={() => mobileActiveIndex = 5}
            onclick={onInsertBelow}
        >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"></line><polyline points="19 12 12 19 5 12"></polyline></svg>
            <span class="btn-label">Add Below</span>
        </button>
        <button type="button"
            class="mobile-toolbar-btn"
            title="New Child"
            data-keep-editor-focus
            onpointerdown={preventEditorBlur}
            aria-label="New Child"
            tabindex={effectiveActiveIndex === 6 ? 0 : -1}
            onfocusin={() => mobileActiveIndex = 6}
            onclick={onNewChild}
        >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
            <span class="btn-label">Add Child</span>
        </button>
        <button type="button"
            class="mobile-toolbar-btn"
            title="Insert Sibling Below"
            data-keep-editor-focus
            onpointerdown={preventEditorBlur}
            aria-label="Insert Sibling Below"
            tabindex={effectiveActiveIndex === 7 ? 0 : -1}
            onfocusin={() => mobileActiveIndex = 7}
            onclick={onInsertSiblingBelow}
        >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="9 10 4 15 9 20"></polyline>
                <path d="M20 4v7a4 4 0 0 1-4 4H4"></path>
            </svg>
            <span class="btn-label">Add Sibling</span>
        </button>
        <button type="button"
            class="mobile-toolbar-btn"
            title="Vote"
            data-keep-editor-focus
            onpointerdown={preventEditorBlur}
            aria-label="Vote"
            tabindex={effectiveActiveIndex === 8 ? 0 : -1}
            onfocusin={() => mobileActiveIndex = 8}
            onclick={onVote}
        >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>
            <span class="btn-label">Vote</span>
        </button>
        <button type="button"
            class="mobile-toolbar-btn"
            title="Delete"
            data-keep-editor-focus
            onpointerdown={preventEditorBlur}
            aria-label="Delete"
            tabindex={effectiveActiveIndex === 9 ? 0 : -1}
            onfocusin={() => mobileActiveIndex = 9}
            onclick={onDelete}
        >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
            <span class="btn-label">Delete</span>
        </button>
    </div>
{/if}

<style>
    .outliner-toolbar {
        position: absolute;
        top: 1rem;
        right: 1rem;
        z-index: 20;
        display: flex;
        gap: 0.375rem;
        font-size: 0.875rem;
        white-space: nowrap;
    }
    .disclosure { position: relative; }
    .outliner-toolbar :is(button, a) {
        display: block;
        background: white;
        color: #263449;
        border: 1px solid #d1d5db;
        border-radius: 0.375rem;
        padding: 0.45rem 0.7rem;
        cursor: pointer;
        text-decoration: none;
        text-align: left;
    }
    .choices {
        position: absolute;
        top: calc(100% + 0.25rem);
        right: 0;
        padding: 0.25rem;
        display: grid;
        background: white;
        border: 1px solid #d1d5db;
        border-radius: 0.5rem;
        box-shadow: 0 4px 16px #0002;
    }
    .choices :is(button, a) { border-color: transparent; }
    .outliner-toolbar :is(button, a):hover { background: #f1f5f9; }
    .outliner-toolbar button[aria-expanded="true"] { background: #dbeafe; border-color: #60a5fa; }
    .outliner-toolbar :is(button, a):focus-visible { outline: 2px solid #2563eb; outline-offset: 1px; }

    .toolbar {
        display: flex;

        justify-content: flex-end;
        align-items: center;
        padding: 8px 16px;
        background: #f5f5f5;
        border-bottom: 1px solid #ddd;
        flex-shrink: 0; /* Prevent toolbar from shrinking */
    }

    .actions {
        display: flex;
        gap: 8px;
    }

    .actions button, .actions a.button-style {
        text-decoration: none;
        color: inherit;
        display: inline-flex;
        align-items: center;
        box-sizing: border-box;
        background: #f0f0f0;
        border: 1px solid #ddd;
        border-radius: 4px;
        padding: 4px 8px;
        cursor: pointer;
        font-size: 14px;
    }

    .actions button:hover, .actions a.button-style:hover {
        background: #e8e8e8;
    }

    .a11y-dialog {
        margin: auto;
        width: min(32rem, calc(100vw - 2rem));
        padding: 0;
        border: none;
        border-radius: 0.75rem;
        background: white;
        box-shadow: 0 18px 48px rgb(0 0 0 / 25%);
    }

    .a11y-dialog::backdrop {
        background: rgb(0 0 0 / 35%);
    }

    .dialog-content {
        padding: 1.25rem;
    }

    .a11y-dialog h2 { margin: 0 0 1rem; font-size: 1.2rem; }
    .a11y-dialog ul { margin: 8px 0 1rem; padding-left: 20px; font-size: 13px; color: #444; }
    .a11y-dialog li { margin-bottom: 8px; }
    .dialog-actions { margin-top: 1.5rem; text-align: right; }

    /* Mobile Action Toolbar */
    .mobile-action-toolbar {
        position: fixed;
        bottom: 0;
        left: 0;
        right: 0;
        display: none; /* Hidden by default on desktop */
        background: white;
        border-top: 1px solid #ddd;
        padding: 8px;
        z-index: 1000;
        align-items: center;
        height: 64px;

        /* Independent horizontal scroller */
        flex-wrap: nowrap;
        justify-content: flex-start;
        gap: 8px;
        overflow-x: auto;
        overflow-y: hidden;
        touch-action: pan-x;
        overscroll-behavior-x: contain;
        -webkit-overflow-scrolling: touch;
        scrollbar-width: none;
    }

    .mobile-action-toolbar::-webkit-scrollbar {
        display: none;
    }

    @media (max-width: 768px) {
        .mobile-action-toolbar {
            display: flex; /* Visible on mobile */
        }
    }

    .mobile-toolbar-btn {
        background: #f0f0f0;
        border: 1px solid #ccc;
        border-radius: 4px;
        padding: 4px 6px;
        cursor: pointer;
        font-size: 14px;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        min-width: 56px;
        height: 52px;
        flex-shrink: 0;
        gap: 2px;
        color: #333;
    }

    .btn-label {
        font-size: 10px;
        line-height: 1;
        white-space: nowrap;
    }

    .mobile-toolbar-btn:hover:not(:disabled) {
        background: #e0e0e0;
    }

    .mobile-toolbar-btn:disabled {
        opacity: 0.45;
        cursor: default;
    }
</style>
