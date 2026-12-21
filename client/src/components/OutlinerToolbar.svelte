<script lang="ts">
    import { MediaQuery } from "svelte/reactivity";
    import { preventEditorBlur } from "../lib/editorFocus";
    import { projectPageDiffRoute } from "../lib/publicProject";
    import { isOnPrem } from "../lib/deployment";

    interface Props {
        pageActions?: import("svelte").Snippet<[boolean]>;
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
        titleActive?: boolean;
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
        titleActive = false,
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

    const phone = new MediaQuery("(max-width: 768px)");
    const sheetId = $props.id();
    let addOpen = $state(false);

    function dismissAdd(event: Event) {
        if (addOpen && event.target instanceof Element && !event.target.closest(".add-actions")) addOpen = false;
    }

    let mobileActiveIndex = $state(0);

    let effectiveActiveIndex = $derived.by(() => {
        const disabledStates = [
            !canUndo,
            !canRedo,
            titleActive, titleActive, false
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

<svelte:window onpointerdown={dismissAdd} onkeydown={(event) => { if (event.key === "Escape") addOpen = false; }} />

{#if mode === "desktop"}
    <div class="toolbar">
        {#if phone.current}
            <button type="button" class="sheet-trigger" aria-label="Page actions" popovertarget={sheetId}>•••</button>
        {/if}
        <div class="actions" id={sheetId} popover={phone.current ? "auto" : undefined}
            role="presentation" onclickcapture={(event) => { if (phone.current) event.currentTarget.hidePopover(); }}>
            {#if phone.current}{@render pageActions?.(true)}{/if}
            <button type="button" aria-label="Add Item" onclick={onAddItem} data-testid="add-item-button" data-keep-editor-focus onpointerdown={preventEditorBlur}>Add Item</button>
            {#if !isOnPrem}<button type="button" aria-label="Add Image" onclick={triggerFileSelect} title="Add Image" data-keep-editor-focus onpointerdown={preventEditorBlur}>Add Image</button>
            <input
                type="file"
                accept="image/*"
                multiple
                bind:this={fileInput}
                onchange={handleFileInputChange}
                style="display: none;"
            />{/if}
            {#if projectName && pageName}
                <a href={projectPageDiffRoute(projectName, pageName)} class="button-style">History / Diff</a>
            {/if}
            <button type="button" class="button-style" onclick={() => { showA11yHelp = true; }}>Keyboard Shortcuts</button>
        </div>
                <dialog class="a11y-dialog" bind:this={a11yDialog} onclose={() => showA11yHelp = false} onclick={handleDialogBackdropClick} aria-labelledby="a11y-dialog-title">
            <div class="dialog-content" role="presentation">
                <h2 id="a11y-dialog-title">Keyboard &amp; accessibility help</h2>
                <ul>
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
        data-keep-editor-focus
        onpointerdown={preventEditorBlur}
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
            title="Indent" disabled={titleActive}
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
            title="Outdent" disabled={titleActive}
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
        <div class="add-actions">
            <button type="button" class="mobile-toolbar-btn" title="Add" aria-expanded={addOpen}
                tabindex={effectiveActiveIndex === 4 ? 0 : -1}
                onfocusin={() => mobileActiveIndex = 4}
                onclick={() => addOpen = !addOpen}>Add</button>
            {#if addOpen}
                <div class="add-menu" role="group" aria-label="Item actions">
                    <button type="button" title="Insert Above" disabled={titleActive} onclick={() => { addOpen = false; onInsertAbove?.(); }}>Above</button>
                    <button type="button" title="Insert Below" disabled={titleActive} onclick={() => { addOpen = false; onInsertBelow?.(); }}>Below</button>
                    <button type="button" title="New Child" onclick={() => { addOpen = false; onNewChild?.(); }}>New Child</button>
                    <button type="button" title="Vote" onclick={() => { addOpen = false; onVote?.(); }}>Vote</button>
                    <button type="button" title="Delete" disabled={titleActive} onclick={() => { addOpen = false; onDelete?.(); }}>Delete</button>
                    <button type="button" onclick={() => addOpen = false}>Cancel</button>
                </div>
            {/if}
        </div>
    </div>
{/if}

<style>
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

        box-sizing: border-box;
        gap: 4px;
    }

    .mobile-action-toolbar > button, .add-actions { flex: 1 1 0; }
    .add-actions > button { width: 100%; }
    .add-menu, .actions[popover] {
        background: white;
        padding: 8px;
        border: 1px solid #ddd;
        border-radius: 12px;
        box-shadow: 0 4px 24px #0002;
        max-height: 60dvh;
        overflow-y: auto;
    }
    .add-menu {
        position: absolute;
        right: 8px;
        bottom: 100%;
        display: grid;
        grid-template-columns: repeat(2, 104px);
    }
    .add-menu button, .sheet-trigger { min-height: 44px; min-width: 44px; }
    .add-menu button:disabled { opacity: .45; }

    @media (max-width: 768px) {
        .mobile-action-toolbar { display: flex; }
        .toolbar { position: absolute; top: 8px; right: 8px; z-index: 2; padding: 0; border: 0; border-radius: 8px; }
        .actions[popover] { margin: auto auto 12px; width: min(90vw, 360px); }
        .actions[popover]:not(:popover-open) { display: none; }
        .actions[popover]::backdrop { background: #0004; }
        .actions, .actions :global(div) { flex-direction: column; align-items: stretch; gap: 6px; }
        .actions :global(button), .actions :global(a) { min-height: 44px; justify-content: center; margin: 0; }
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
        min-width: 44px;
        height: 48px;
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
