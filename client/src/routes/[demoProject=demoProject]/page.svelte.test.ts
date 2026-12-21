import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { store } from "../../stores/store.svelte";
import { yjsStore } from "../../stores/yjsStore.svelte";
import { setPage } from "../../tests/mocks/appState.svelte";
import DemoPage from "./+page.svelte";

// The route reads its project from the URL, so the page store must supply it.
vi.mock("$app/state", () => import("../../tests/mocks/appState.svelte"));
setPage({ params: { demoProject: "demo" }, url: new URL("http://localhost/demo") });

// Mock dependencies
vi.mock("../../lib/demoSeed", () => ({
    seedDemo: vi.fn().mockResolvedValue({ ok: true, reset: false }),
    DEMO_PROJECT_NAME: "demo",
    SeedDemoError: class SeedDemoError extends Error {
        rateLimitMs?: number;
    },
}));

vi.mock("../../services", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../services")>();
    const Y = await import("yjs");
    return {
        ...actual,
        acquireDemoClient: vi.fn().mockResolvedValue({
            getProject: () => {
                const doc = new Y.Doc();
                doc.getMap("metadata").set("title", "demo");
                return {
                    ydoc: doc,
                };
            },
        }),
        releaseDemoClient: vi.fn().mockReturnValue(0),
        resetDemoClientState: vi.fn(),
        removeYjsClientByProjectId: vi.fn(),
    };
});

vi.mock("../../schema/app-schema", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../schema/app-schema")>();

    return {
        ...actual,
        Project: {
            fromDoc: vi.fn().mockImplementation((ydoc) => {
                // Return a basic mock project using the provided ydoc, rather than
                // creating a completely new Y.Doc, so it matches the instance in the client
                return {
                    ydoc,
                    addPage: vi.fn(),
                    items: { find: vi.fn() },
                };
            }),
            createInstance: actual.Project.createInstance,
        },
    };
});

describe("Demo Page Reset Button", () => {
    beforeEach(() => {
        cleanup();
        vi.clearAllMocks();

        // Reset stores to default states
        store.project = undefined;
        store.currentPage = undefined;

        // Mock internal properties that are expected to be available
        Object.defineProperty(store, "pages", { value: { current: [] }, configurable: true });
        Object.defineProperty(store, "pagesVersion", { get: () => 0, set: () => {}, configurable: true });

        yjsStore.yjsClient = undefined;
    });

    it("should render reset button with default styles when not loading or resetting", async () => {
        render(DemoPage);

        // Wait for initializeDemo to finish
        await new Promise(resolve => setTimeout(resolve, 0));

        await fireEvent.click(screen.getByText("Demo management"));
        const resetButton = screen.getByTestId("demo-reset-button");

        expect(resetButton).toBeInTheDocument();
        // Since initializeDemo finished, it should not be loading or resetting
        expect(resetButton).not.toBeDisabled();
        expect(resetButton).toHaveClass("bg-white");
        expect(resetButton).toHaveClass("text-red-700");
        expect(resetButton).toHaveClass("hover:bg-red-50");

        // Ensure it doesn't have the disabled classes
        expect(resetButton).not.toHaveClass("bg-gray-300");
        expect(resetButton).not.toHaveClass("text-gray-500");
        expect(resetButton).not.toHaveClass("cursor-not-allowed");
    });

    it("should open confirmation dialog and then apply disabled styling during reset", async () => {
        // mock dialog methods for jsdom
        HTMLDialogElement.prototype.showModal = vi.fn(function(this: HTMLDialogElement) {
            this.open = true;
        });
        HTMLDialogElement.prototype.close = vi.fn(function(this: HTMLDialogElement) {
            this.open = false;
        });

        render(DemoPage);

        // Wait for initializeDemo to finish
        await new Promise(resolve => setTimeout(resolve, 0));

        await fireEvent.click(screen.getByText("Demo management"));
        const resetButton = screen.getByTestId("demo-reset-button");

        // Click to open dialog
        await fireEvent.click(resetButton);

        // Wait a tick for Svelte $effect to open the dialog
        await new Promise(resolve => setTimeout(resolve, 0));

        // Find the confirm button in the dialog. Use findByText inside the dialog context or just findByRole
        // Since getByRole had an error, there might be multiple or it might not be visible.
        // The error previously was: "Received element is not disabled: <button data-testid="demo-reset-button" ..."
        // This implies fireEvent.click(confirmButton) clicked the wrong button OR we didn't mock seedDemo correctly to keep it pending.

        // Let's find the confirm button explicitly
        const confirmButton = await screen.findByRole("button", { name: "Reset" });

        const { seedDemo } = await import("../../lib/demoSeed");
        let resolveSeed: (val: unknown) => void;
        (seedDemo as import("vitest").Mock).mockImplementationOnce(() =>
            new Promise((resolve) => {
                resolveSeed = resolve;
            })
        );

        await fireEvent.click(confirmButton);

        // Wait a tick for the state to update
        await new Promise(resolve => setTimeout(resolve, 0));

        // After click, isResetting should be true because the mock hasn't resolved
        expect(resetButton).toBeDisabled();
        expect(resetButton).toHaveClass("bg-gray-300");
        expect(resetButton).toHaveClass("text-gray-500");
        expect(resetButton).toHaveClass("cursor-not-allowed");

        // Ensure it doesn't have the active classes
        expect(resetButton).not.toHaveClass("bg-white");
        expect(resetButton).not.toHaveClass("hover:bg-red-50");

        // Clean up
        resolveSeed!({ ok: true });
    });
});
