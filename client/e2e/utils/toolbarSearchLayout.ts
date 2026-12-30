import { expect, type Locator, type Page, type TestInfo } from "@playwright/test";
import { TestHelpers } from "./testHelpers";

export async function seedDestination(page: Page) {
    const projectName = await page.getByTestId("toolbar-project-name").innerText();
    await TestHelpers.seedProjectDataOnly(page, null, ["Destination body"], {
        projectName,
        pageName: "Destination",
    });
    await page.reload();
    await TestHelpers.waitForAppReady(page);
}

export async function measureSearchLayout(toolbar: Locator) {
    return toolbar.evaluate(async header => {
        function rect(element: Element) {
            const { x, y, width, height } = element.getBoundingClientRect();
            return { x, y, width, height };
        }

        function center(element: Element) {
            const { x, y, width, height } = rect(element);
            return { x: x + width / 2, y: y + height / 2 };
        }

        function measure() {
            const view = header.ownerDocument.defaultView!;
            const wrapper = header.querySelector(".page-search-box")!;
            const input = wrapper.querySelector("input")!;
            const clear = wrapper.querySelector(".clear-button");
            const status = wrapper.querySelector('[role="status"]');
            return {
                viewport: { width: view.innerWidth, height: view.innerHeight },
                toolbar: rect(header),
                wrapper: rect(wrapper),
                query: input.value,
                input: rect(input),
                searchIcon: center(wrapper.querySelector(".search-icon")!),
                clearButton: clear ? center(clear) : undefined,
                clearIcon: clear ? center(clear.querySelector(".clear-icon")!) : undefined,
                status: status ? rect(status) : undefined,
            };
        }

        await document.fonts.ready;
        let previous = measure();
        let stableFrames = 0;
        for (let frame = 0; frame < 60; frame++) {
            await new Promise(requestAnimationFrame);
            const current = measure();
            stableFrames = JSON.stringify(current) === JSON.stringify(previous) ? stableFrames + 1 : 0;
            if (stableFrames === 3) return current;
            previous = current;
        }
        throw new Error("Toolbar search layout did not settle");
    });
}

type Layout = Awaited<ReturnType<typeof measureSearchLayout>>;

export async function expectSearchLayouts(testInfo: TestInfo, states: Record<string, Layout> & { matching: Layout; }) {
    await testInfo.attach("toolbar-geometry", {
        body: JSON.stringify(states, null, 2),
        contentType: "application/json",
    });
    for (const [phase, layout] of Object.entries(states)) {
        expectSearchLayout(phase, layout, states.matching);
    }
}

function expectSearchLayout(phase: string, layout: Layout, matching: Layout) {
    function near(label: string, actual: number, expected: number) {
        expect.soft(Math.abs(actual - expected), `${phase} ${label} (${actual} vs ${expected})`).toBeLessThanOrEqual(1);
    }

    expect(layout.viewport).toEqual(matching.viewport);
    for (const part of ["toolbar", "wrapper", "input"] as const) {
        for (const key of ["x", "y", "width", "height"] as const) {
            near(`${part}.${key}`, layout[part][key], matching[part][key]);
        }
    }

    const { input, status } = layout;
    for (const part of ["searchIcon", "clearButton", "clearIcon"] as const) {
        if (!layout.query && part !== "searchIcon") continue;
        const center = layout[part];
        expect(center, `${phase} ${part}`).toBeTruthy();
        near(`${part}.x`, center.x, matching[part].x);
        near(`${part}.y`, center.y, matching[part].y);
        near(`${part} vertical alignment`, center.y, input.y + input.height / 2);
    }

    if (status) {
        expect(status.width).toBeGreaterThan(0);
        expect(status.height).toBeGreaterThan(0);
        near("status left", status.x, input.x);
        near("status right", status.x + status.width, input.x + input.width);
        near("status top", status.y, input.y + input.height);
    }
}
