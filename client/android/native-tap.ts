import { JSDOM } from "jsdom";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";

const chrome = "com.android.chrome";
const gboard = "com.google.android.inputmethod.latin";
type Target =
    | "Page actions"
    | "Find and Replace"
    | "Search"
    | "s"
    | "u"
    | "n"
    | "Next"
    | "Previous"
    | "Close Search Panel";

function bounds(node: Element) {
    const raw = node.getAttribute("bounds") ?? "";
    const match = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(raw);
    assert(match, "Invalid screen bounds: " + raw);
    const [left, top, right, bottom] = match.slice(1).map(Number);
    return { left, top, right, bottom };
}

// Resolve each tap from a fresh Android accessibility snapshot. Never infer
// keyboard positions from the viewport, screen size, or a previous key.
export function resolveTarget(xml: string, target: Target, shown: boolean, width: number, height: number) {
    const dom = new JSDOM(xml, { contentType: "text/xml" });
    try {
        const doc = dom.window.document;
        const windows = Array.from(doc.querySelectorAll('display[id="0"] > window'));
        const app = windows.filter(w => w.matches('[type="TYPE_APPLICATION"][focused="true"]'));
        assert.equal(app.length, 1, "Expected one focused application");
        assert.equal(app[0].querySelector("hierarchy > node")?.getAttribute("package"), chrome);
        const keyboards = windows.filter(w => w.getAttribute("type") === "TYPE_INPUT_METHOD");
        assert.equal(keyboards.length, shown ? 1 : 0, "Unexpected keyboard visibility");
        if (shown) assert.equal(keyboards[0].querySelector("hierarchy > node")?.getAttribute("package"), gboard);
        const key = target.length === 1;
        assert(!key || shown);
        const win = key ? keyboards[0] : app[0];
        const pkg = key ? gboard : chrome;
        assert.equal(win.querySelector("hierarchy")?.getAttribute("rotation"), "0");
        const nodes = Array.from(win.querySelectorAll('node[enabled="true"][clickable="true"]'))
            .filter(n => n.closest("window") === win && n.getAttribute("package") === pkg);
        const match = (name: string) =>
            nodes.filter(n => [n.getAttribute("text"), n.getAttribute("content-desc")].includes(name));
        const candidates = match(target).filter(n =>
            key || n.getAttribute("class")
                === (target === "Search" ? "android.widget.EditText" : "android.widget.Button")
        );
        assert.equal(candidates.length, 1, "Missing or ambiguous native control: " + target);
        const node = candidates[0];
        const box = bounds(node);
        const frame = bounds(win);
        const { left, top, right, bottom } = box;
        assert(left < right && top < bottom && left >= frame.left && right <= frame.right
            && top >= frame.top && bottom <= frame.bottom && right <= width && bottom <= height && width < height);
        const x = Math.floor((left + right) / 2);
        const y = Math.floor((top + bottom) / 2);
        if (key) {
            // Distinguish a key from a suggestion using both neighbours on English QWERTY.
            const row = ["qwertyuiop", "asdfghjkl", "zxcvbnm"].find(r => r.includes(target))!;
            for (const delta of [-1, 1]) {
                const adjacent = match(row[row.indexOf(target) + delta]);
                assert.equal(adjacent.length, 1, "Unexpected Gboard layout");
                const other = bounds(adjacent[0]);
                assert(other.top <= y && y < other.bottom && (delta < 0 ? other.right <= left : other.left >= right));
            }
        }
        const layer = Number(win.getAttribute("layer"));
        assert(win.hasAttribute("layer") && Number.isInteger(layer));
        for (const overlay of windows.filter(w => Number(w.getAttribute("layer")) > layer)) {
            const r = bounds(overlay);
            assert(x < r.left || x >= r.right || y < r.top || y >= r.bottom, "Tap obscured by another window");
        }
        return { target, pkg, window: win.getAttribute("type"), box, x, y };
    } finally {
        dom.window.close();
    }
}

export function nativeTaps(
    adb: (...args: string[]) => Buffer,
    output: (name: string) => string,
    record: (data: object) => void,
) {
    const shell = (...args: string[]) => adb("shell", ...args).toString().trim();
    assert.equal(shell("getprop", "ro.build.version.sdk"), "35");
    assert.equal(shell("getprop", "ro.product.cpu.abi"), "x86_64");
    const ime = shell("settings", "get", "secure", "default_input_method");
    assert.equal(ime.split("/")[0], gboard);
    const version = shell("dumpsys", "package", gboard).match(/versionName=(\S+)/)?.[1];
    assert(version, "Missing Gboard version");
    record({ ime, version });
    let sequence = 0;
    return (target: Target, shown: boolean) => {
        const step = "tap-" + ++sequence;
        const remote = "/data/local/tmp/search-" + randomUUID() + ".xml";
        try {
            shell("uiautomator", "dump", "--windows", remote);
            const xml = shell("cat", remote);
            writeFileSync(output(step + ".xml"), xml);
            const png = adb("exec-out", "screencap", "-p");
            writeFileSync(output(step + ".png"), png);
            const point = resolveTarget(xml, target, shown, png.readUInt32BE(16), png.readUInt32BE(20));
            const flag = shell("dumpsys", "input_method").match(/\bmInputShown=(true|false)\b/)?.[1];
            assert.equal(flag, String(shown));
            assert.equal(shell("settings", "get", "secure", "default_input_method"), ime);
            record({ step, ime, shown, ...point });
            shell("input", "tap", String(point.x), String(point.y));
            record({ step, sent: true });
        } catch (error) {
            record({ step, target, error: String(error) });
            throw error;
        } finally {
            shell("rm", "-f", remote);
        }
    };
}
