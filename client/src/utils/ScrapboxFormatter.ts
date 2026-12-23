import { buildRegExp, type MatchPosition, nextCodePointIndex, type SearchOptions } from "../lib/search";
import { store } from "../stores/store.svelte";
import { iterateItems } from "./itemTraversal";
/**
 * Interface representing a format token
 */
interface FormatToken {
    type:
        | "text"
        | "bold"
        | "italic"
        | "strikethrough"
        | "underline"
        | "code"
        | "link"
        | "internalLink"
        | "quote"
        | "image";
    content: string;
    children?: FormatToken[];
    start: number;
    end: number;
    url?: string; // For links
    isProjectLink?: boolean;
}

/**
 * Utility class for processing Scrapbox syntax formatting
 */
export class ScrapboxFormatter {
    /**
     * Encodes URL path segments, preserving '/'
     * @param s String to encode
     * @returns Encoded string
     */
    private static encodeUrlPathSegment(s: string): string {
        return s.split("/").map(encodeURIComponent).join("/");
    }

    /**
     * Map of characters to their HTML entity equivalents
     */
    private static readonly ESCAPE_MAP: Record<string, string> = {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;",
        "\x00": "", // Strip null bytes for security
    };
    /* eslint-disable no-control-regex */
    private static readonly RX_ESCAPE = /[&<>"'\x00]/g;
    /* eslint-enable no-control-regex */
    // eslint-disable-next-line no-control-regex
    private static readonly RX_PLACEHOLDER = /\x01HTML_\d+\x01/g;
    private static readonly RX_SANITIZED_URL = /^\s*(javascript|vbscript|data):/i;

    public static applySearchHighlight(
        html: string,
        searchQuery: string,
        options?: SearchOptions,
        active?: { text: string; range: MatchPosition; },
    ): string {
        if (!searchQuery) return html;
        const regex = buildRegExp(searchQuery, options);
        let result = "";
        let lastIndex = 0;
        const tagRegex = /<[^>]*>/g;
        let match;

        const decode = (node: string) =>
            node
                .replace(/&amp;/g, "&")
                .replace(/&lt;/g, "<")
                .replace(/&gt;/g, ">")
                .replace(/&quot;/g, '"')
                .replace(/&#039;/g, "'");

        const target = active && this.calibrateSearchRange(active.text, active.range, html, tagRegex, decode);
        const highlightTextNode = (textNode: string, run: number): string => {
            const unescaped = decode(textNode);
            let res = "";
            let textLastIndex = 0;
            let textMatch;
            regex.lastIndex = 0;

            while ((textMatch = regex.exec(unescaped)) !== null) {
                const textBefore = unescaped.substring(textLastIndex, textMatch.index);
                res += ScrapboxFormatter.escapeHtml(textBefore);
                const current = target?.run === run && textMatch.index === target.index
                    && textMatch[0].length === target.length;
                res += `<span class="search-highlight"${current ? ' aria-current="true"' : ""}>${
                    ScrapboxFormatter.escapeHtml(textMatch[0])
                }</span>`;
                textLastIndex = regex.lastIndex;
                if (textMatch[0].length === 0) regex.lastIndex = nextCodePointIndex(unescaped, regex.lastIndex);
            }
            res += ScrapboxFormatter.escapeHtml(unescaped.substring(textLastIndex));
            return res;
        };

        let run = 0;
        while ((match = tagRegex.exec(html)) !== null) {
            const textBefore = html.substring(lastIndex, match.index);
            if (textBefore) {
                result += highlightTextNode(textBefore, run);
            }
            run++;
            result += match[0];
            lastIndex = tagRegex.lastIndex;
        }
        const textAfter = html.substring(lastIndex);
        if (textAfter) {
            result += highlightTextNode(textAfter, run);
        }
        return result;
    }

    // Align escaped text runs before the legacy entity decoding changes their lengths.
    // Control-character rendering normally exposes the entire source verbatim.
    private static calibrateSearchRange(
        text: string,
        range: MatchPosition,
        html: string,
        tags: RegExp,
        decode: (node: string) => string,
    ): (MatchPosition & { run: number; }) | undefined {
        const { index, length } = range;
        if (!length || text.includes("\x01") || text.includes("\x00")) return undefined;
        const runs = html.split(tags);
        const visible = runs.join("");
        const spans: MatchPosition[] = [];
        if (visible === this.escapeHtml(text)) {
            spans.push({ index: 0, length: text.length });
        } else {
            // Only the selected formatted item needs a source map. Replay the unchanged
            // input and reject a map from any other rendering mode.
            if (this.formatToHtmlAdvanced(text, undefined, undefined, spans) !== html) return undefined;
            spans.sort((a, b) => a.index - b.index);
        }

        let projected = "";
        let target: number | undefined;
        for (const span of spans) {
            const raw = text.slice(span.index, span.index + span.length);
            if (index >= span.index && index + length <= span.index + span.length) {
                target = projected.length + this.escapeHtml(raw.slice(0, index - span.index)).length;
            }
            projected += this.escapeHtml(raw);
        }
        if (target === undefined || projected !== visible) return undefined;
        const selected = text.slice(index, index + length);
        const escaped = this.escapeHtml(selected);
        for (const [run, value] of runs.entries()) {
            if (target < value.length) {
                if (!value.startsWith(escaped, target)) return undefined;
                const before = decode(value.slice(0, target));
                const after = decode(value.slice(target + escaped.length));
                if (before + selected + after !== decode(value)) return undefined;
                return { run, index: before.length, length };
            }
            target -= value.length;
        }
        return undefined;
    }

    public static escapeHtml(str: string): string {
        // Fast path: if no special characters, return original string
        // This optimization improves performance by ~30% for plain text
        if (str.search(ScrapboxFormatter.RX_ESCAPE) === -1) {
            return str;
        }
        return str.replace(ScrapboxFormatter.RX_ESCAPE, (match) => ScrapboxFormatter.ESCAPE_MAP[match]);
    }

    /**
     * Sanitizes a URL to prevent XSS
     * @param url URL to sanitize
     * @returns Sanitized URL (or original if safe)
     */
    static sanitizeUrl(url: string): string {
        if (!url) return "";
        // Strip null bytes (and other invisible control chars) before checking regex
        // This is crucial because escapeHtml() strips \x00, which can allow bypass
        // e.g. "javas\x00cript:" -> regex fails -> escapeHtml -> "javascript:" -> XSS
        let checkUrl = url;
        // Optimization: Fast path to avoid replace() allocation if no null bytes are present
        if (checkUrl.includes("\x00")) {
            /* eslint-disable no-control-regex */
            checkUrl = checkUrl.replace(/\x00/g, "");
            /* eslint-enable no-control-regex */
        }

        // Prevent javascript:, vbscript:, data:
        if (ScrapboxFormatter.RX_SANITIZED_URL.test(checkUrl)) {
            return "unsafe:" + url;
        }
        return url;
    }

    /**
     * Formats text as bold
     * @param text Text to format
     * @returns Formatted bold text
     */
    static bold(text: string): string {
        // Remove bold if already bold
        if (text.startsWith("[[") && text.endsWith("]]")) {
            return text.substring(2, text.length - 2);
        }
        return `[[${text}]]`;
    }

    /**
     * Formats text as italic
     * @param text Text to format
     * @returns Formatted italic text
     */
    static italic(text: string): string {
        // Remove italic if already italic (requires space)
        if (text.startsWith("[/ ") && text.endsWith("]")) {
            return text.substring(3, text.length - 1);
        }
        return `[/ ${text}]`;
    }

    /**
     * Applies strikethrough to text
     * @param text Text to format
     * @returns Text with strikethrough applied
     */
    static strikethrough(text: string): string {
        // Remove strikethrough if already applied
        if (text.startsWith("[-") && text.endsWith("]")) {
            return text.substring(2, text.length - 1);
        }
        return `[-${text}]`;
    }

    /**
     * Formats text as code
     * @param text Text to format
     * @returns Formatted code text
     */
    static code(text: string): string {
        // Remove code format if already applied
        if (text.startsWith("`") && text.endsWith("`")) {
            return text.substring(1, text.length - 1);
        }
        return `\`${text}\``;
    }

    /**
     * Applies underline to text
     * @param text Text to format
     * @returns Text with underline applied
     */
    static underline(text: string): string {
        // Remove underline if already applied
        if (text.startsWith("<u>") && text.endsWith("</u>")) {
            return text.substring(3, text.length - 4);
        }
        return `<u>${text}</u>`;
    }

    /**
     * Checks if text has a specific format
     * @param text Text to check
     * @returns Format type (bold, italic, strikethrough, underline, code) or null
     */
    static getFormatType(text: string): "bold" | "italic" | "strikethrough" | "underline" | "code" | null {
        if (text.startsWith("[[") && text.endsWith("]]")) {
            return "bold";
        } else if (text.startsWith("[/ ") && text.endsWith("]")) {
            return "italic";
        } else if (text.startsWith("[-") && text.endsWith("]")) {
            return "strikethrough";
        } else if (text.startsWith("<u>") && text.endsWith("</u>")) {
            return "underline";
        } else if (text.startsWith("`") && text.endsWith("`")) {
            return "code";
        }
        return null;
    }

    /**
     * Tokenizes text
     * @param text Text to parse
     * @returns Array of tokens
     */
    static tokenize(text: string): FormatToken[] {
        if (!text) return [];

        // Strip control characters that are used for internal processing
        /* eslint-disable no-control-regex */
        text = text.replace(/\x01/g, "");
        /* eslint-enable no-control-regex */

        // Formatting patterns
        const patterns = [
            { type: "bold", start: "[[", end: "]]", regex: /\[\[(.*?)\]\]/g },
            // Italic - space required: [/ text]
            { type: "italic", start: "[/ ", end: "]", regex: /\[\/\s+([^\]]*)\]/g },
            // Project internal link - no space: [/project/page] or [/page]
            { type: "internalLink", start: "[/", end: "]", regex: /\[\/([^\s\]]+)\]/g },
            { type: "strikethrough", start: "[-", end: "]", regex: /\[-(.*?)\]/g },
            { type: "underline", start: "<u>", end: "</u>", regex: /<u>(.*?)<\/u>/g },
            { type: "code", start: "`", end: "`", regex: /`(.*?)`/g },
            {
                type: "link",
                start: "[",
                end: "]",
                // Parse URL and optional label (allow if label is whitespace only)
                regex: /\[(https?:\/\/[^\s\]]+)(?:\s+([^\]]*))?\]/g,
            },
            // Normal internal link (page-name format) - allow page names with hyphens
            { type: "internalLink", start: "[", end: "]", regex: /\[([^[\]]+?)\]/g },
            { type: "quote", start: "> ", end: "", regex: /^>\s(.*?)$/gm },
        ];

        // Find all formatting matches
        const matches: {
            type: string;
            start: number;
            end: number;
            content: string;
            url?: string;
            isProjectLink?: boolean;
        }[] = [];

        // Process formatting matches
        patterns.forEach(pattern => {
            let match;
            while ((match = pattern.regex.exec(text)) !== null) {
                const startIndex = match.index;
                const endIndex = startIndex + match[0].length;
                const content = match[1];
                const isProjectLink = pattern.type === "internalLink" && pattern.start === "[/";

                // Save URL and label for links
                if (pattern.type === "link") {
                    const url = match[1];
                    const rawLabel = match[2];
                    const label = rawLabel && rawLabel.trim() !== "" ? rawLabel.trim() : url;
                    matches.push({
                        type: pattern.type,
                        start: startIndex,
                        end: endIndex,
                        content: label,
                        url,
                    });
                } else {
                    matches.push({
                        type: pattern.type,
                        start: startIndex,
                        end: endIndex,
                        content: content,
                        isProjectLink,
                    });
                }
            }
        });

        // Sort matches by start position
        matches.sort((a, b) => a.start - b.start);

        // Handle overlapping or nested matches
        const validMatches: {
            type: string;
            start: number;
            end: number;
            content: string;
            url?: string;
            isProjectLink?: boolean;
        }[] = [];

        for (const match of matches) {
            // Check for overlap with existing valid matches
            let isValid = true;

            for (const validMatch of validMatches) {
                // Invalid if fully contained
                if (match.start >= validMatch.start && match.end <= validMatch.end) {
                    isValid = false;
                    break;
                }

                // Invalid if partially overlapping
                if (match.start < validMatch.end && match.end > validMatch.start) {
                    isValid = false;
                    break;
                }
            }

            if (isValid) {
                validMatches.push(match);
            }
        }

        // Sort valid matches again
        validMatches.sort((a, b) => a.start - b.start);

        // Convert to tokens
        const tokens: FormatToken[] = [];
        let lastIndex = 0;

        for (const match of validMatches) {
            // Add text before match if present
            if (match.start > lastIndex) {
                tokens.push({
                    type: "text",
                    content: text.substring(lastIndex, match.start),
                    start: lastIndex,
                    end: match.start,
                });
            }

            // Add format token
            tokens.push({
                type: match.type as
                    | "bold"
                    | "italic"
                    | "strikethrough"
                    | "underline"
                    | "code"
                    | "link"
                    | "internalLink"
                    | "quote",
                content: match.content,
                start: match.start,
                end: match.end,
                url: "url" in match ? String((match as Record<string, unknown>).url) : "",
                isProjectLink: match.isProjectLink,
            });

            lastIndex = match.end;
        }

        // Add remaining text after last match
        if (lastIndex < text.length) {
            tokens.push({
                type: "text",
                content: text.substring(lastIndex),
                start: lastIndex,
                end: text.length,
            });
        }

        return tokens;
    }

    /**
     * Converts tokens to HTML
     * @param tokens Tokens to convert
     * @returns HTML string
     */
    static tokensToHtml(tokens: FormatToken[]): string {
        let html = "";

        for (const token of tokens) {
            const rawContent = token.content ?? "";
            const content = this.escapeHtml(rawContent);

            switch (token.type) {
                case "bold":
                    html += `<strong>${content}</strong>`;
                    break;
                case "italic":
                    html += `<em>${content}</em>`;
                    break;
                case "strikethrough":
                    html += `<s>${content}</s>`;
                    break;
                case "underline":
                    html += `<u>${content}</u>`;
                    break;
                case "code":
                    html += `<code>${content}</code>`;
                    break;
                case "link":
                    html += `<a href="${
                        this.escapeHtml(ScrapboxFormatter.sanitizeUrl(token.url ?? ""))
                    }" target="_blank" rel="noopener noreferrer">${content}</a>`;
                    break;
                case "internalLink": {
                    const isProjectLink = token.isProjectLink === true || rawContent.startsWith("/");
                    if (isProjectLink) {
                        const normalizedRaw = rawContent.startsWith("/") ? rawContent.slice(1) : rawContent;
                        const escapedNormalized = this.escapeHtml(normalizedRaw);
                        const encodedNormalized = this.encodeUrlPathSegment(normalizedRaw);
                        const parts = normalizedRaw.split("/").filter(p => p);

                        if (parts.length >= 2) {
                            const projectName = parts[0];
                            const pageName = parts.slice(1).join("/");
                            let existsClassTokens;
                            try {
                                existsClassTokens = this.checkPageExists(pageName, projectName)
                                    ? "page-exists"
                                    : "page-not-exists";
                            } catch {
                                existsClassTokens = "page-not-exists";
                            }

                            const escapedProjectName = this.escapeHtml(projectName);
                            const escapedPageName = this.escapeHtml(pageName);
                            html +=
                                `<span class="link-preview-wrapper"><a href="/${encodedNormalized}" class="internal-link project-link ${existsClassTokens}" data-project="${escapedProjectName}" data-page="${escapedPageName}">${escapedNormalized}</a></span>`;
                        } else {
                            html +=
                                `<a href="/${encodedNormalized}" class="internal-link project-link">${escapedNormalized}</a>`;
                        }
                    } else {
                        const existsClass = this.checkPageExists(rawContent) ? "page-exists" : "page-not-exists";
                        const projectPrefix = this.getProjectPrefix();
                        const encodedContent = this.encodeUrlPathSegment(rawContent);
                        html +=
                            `<span class="link-preview-wrapper"><a href="${projectPrefix}/${encodedContent}" class="internal-link ${existsClass}" data-page="${content}">${content}</a></span>`;
                    }
                    break;
                }
                case "quote":
                    html += `<blockquote>${content}</blockquote>`;
                    break;
                case "text":
                default:
                    html += content;
                    break;
            }
        }

        return html;
    }

    /**
     * Converts Scrapbox syntax text to HTML
     * @param text Text to convert
     * @returns Text converted to HTML
     */
    /**
     * Checks if a URL is an image
     * @param url URL to check
     * @returns Returns true if it's an image URL
     */
    static isImageUrl(url: string): boolean {
        return /\.(jpeg|jpg|gif|png|svg|webp|bmp)$/i.test(url);
    }

    /**
     * Converts Scrapbox syntax text to HTML
     * @param text Text to convert
     * @returns Text converted to HTML
     */
    static formatToHtml(text: string, searchQuery?: string, options?: SearchOptions): string {
        if (!text) return "";

        if (!this.hasFormatting(text)) {
            return this.escapeHtml(text);
        }

        // Use implementation supporting nested formatting
        return this.formatToHtmlAdvanced(text, searchQuery, options);
    }

    // Regex patterns for formatToHtmlAdvanced
    private static readonly RX_HTML_UNDERLINE = /<u>(.*?)<\/u>/g;
    private static readonly RX_HTML_PROJECT_LINK = /\[\/([^\s\]]+)\]/g;
    private static readonly RX_HTML_STRIKETHROUGH = /\[-(.*?)\]/g;
    private static readonly RX_HTML_CODE = /`(.*?)`/g;
    private static readonly RX_HTML_EXT_LINK = /\[(https?:\/\/[^\s\]]+)(?:\s+([^\]]*))?\]/g;
    private static readonly RX_HTML_BARE_URL = /(?<!\[)(https?:\/\/[^\s\]]+)/g;
    private static readonly RX_HTML_INT_LINK = /\[([^[\]]+?)\]/g;

    /**
     * Function to match italics considering bracket balance
     */
    private static matchBalancedItalic(text: string): Array<{ start: number; end: number; content: string; }> {
        // Fast path
        if (!text.includes("[/ ")) return [];

        const matches: Array<{ start: number; end: number; content: string; }> = [];
        let i = 0;
        while (i < text.length - 2) {
            if (text[i] === "[" && text[i + 1] === "/" && text[i + 2] === " ") {
                // Found start of italic: [/ (space required)
                const startContent = i + 3;
                let j = i + 3;
                let bracketDepth = 1;

                while (j < text.length && bracketDepth > 0) {
                    if (j < text.length - 1 && text[j] === "[" && text[j + 1] === "[") {
                        // Start of nested bold
                        bracketDepth += 2;
                        j += 2;
                    } else if (j < text.length - 1 && text[j] === "]" && text[j + 1] === "]") {
                        // End of nested bold
                        bracketDepth -= 2;
                        j += 2;
                    } else if (text[j] === "[" && (j + 1 >= text.length || text[j + 1] !== "[")) {
                        // Single [ (internal link, etc.)
                        bracketDepth++;
                        j++;
                    } else if (text[j] === "]") {
                        bracketDepth--;
                        if (bracketDepth === 0) {
                            // Match complete
                            matches.push({
                                start: i,
                                end: j + 1,
                                content: text.substring(startContent, j),
                            });
                            i = j + 1;
                            break;
                        } else {
                            j++;
                        }
                    } else {
                        j++;
                    }
                }

                if (bracketDepth > 0) {
                    // Move to next character if no match
                    i++;
                }
            } else {
                i++;
            }
        }
        return matches;
    }

    /**
     * Advanced conversion supporting combined formatting (recursive processing)
     * @param text Text to convert
     * @returns Text converted to HTML
     */
    static formatToHtmlAdvanced(
        text: string,
        searchQuery?: string,
        options?: SearchOptions,
        spans?: MatchPosition[],
    ): string {
        if (!text) return "";

        // Strip control characters that are used for internal processing
        /* eslint-disable no-control-regex */
        text = text.replace(/\x01/g, "");
        /* eslint-enable no-control-regex */

        let leadingCheckboxHtml = "";
        const checkboxMatch = text.match(/^(\s*)\[([ x])\]\s/);
        if (checkboxMatch) {
            const leadingSpaces = checkboxMatch[1];
            const isChecked = checkboxMatch[2] === "x";
            const remainderText = text.substring(checkboxMatch[0].length);
            const ariaLabel = ScrapboxFormatter.escapeHtml(remainderText);
            leadingCheckboxHtml =
                `${leadingSpaces}<input type="checkbox" class="inline-checkbox" aria-label="${ariaLabel}" ${
                    isChecked ? 'checked="checked"' : ""
                } /> `;
            if (leadingSpaces) spans?.push({ index: 0, length: leadingSpaces.length });
            spans?.push({ index: checkboxMatch[0].length - 1, length: 1 });
            text = remainderText;
        }

        const widths = spans && new Map<string, number>();
        const prefix = checkboxMatch?.[0].length ?? 0;
        // Temporarily replace underline tags with placeholders
        const underlinePlaceholders: string[] = [];
        const underlineOffsets: number[] = [];
        let tempText = text;
        // Optimization: Skip expensive regex replacement if <u> tag is absent
        // RX_HTML_UNDERLINE is case-sensitive (/<u>...<\/u>/g), so checking for "<u>" is safe
        if (text.includes("<u>")) {
            tempText = text.replace(ScrapboxFormatter.RX_HTML_UNDERLINE, (match, content, offset) => {
                if (spans) underlineOffsets.push(prefix + offset + 3);
                const placeholder = `__UNDERLINE_${underlinePlaceholders.length}__`;
                widths?.set(placeholder, match.length);
                underlinePlaceholders.push(content);
                return placeholder;
            });
        }

        // Global placeholder map (shared between recursive calls)
        const globalPlaceholders: Map<string, string> = new Map();
        let globalPlaceholderIndex = 0;

        // Formatting replaces raw tokens with variable-width placeholders. Keep their
        // original widths only when collecting source spans for the selected item.
        const placeholders = underlinePlaceholders.length
            ? new RegExp(ScrapboxFormatter.RX_PLACEHOLDER.source + "|__UNDERLINE_[0-9]+__", "g")
            : ScrapboxFormatter.RX_PLACEHOLDER;
        const width = (fragment: string) => {
            let size = fragment.length;
            if (widths) {
                for (const [key] of fragment.matchAll(placeholders)) {
                    size += (widths.get(key) ?? key.length) - key.length;
                }
            }
            return size;
        };
        const plain = (fragment: string, base: number) => {
            if (!spans) return;
            let last = 0;
            for (const match of fragment.matchAll(placeholders)) {
                const length = match.index - last;
                if (length) spans.push({ index: base, length });
                base += length + (widths?.get(match[0]) ?? match[0].length);
                last = match.index + match[0].length;
            }
            if (last < fragment.length) spans.push({ index: base, length: fragment.length - last });
        };

        // Function to generate placeholders (use control characters to avoid recognition as internal links)
        const createPlaceholder = (html: string, raw: string): string => {
            const placeholder = `\x01HTML_${globalPlaceholderIndex++}\x01`;
            widths?.set(placeholder, width(raw));
            globalPlaceholders.set(placeholder, html);
            return placeholder;
        };

        // Function to process formatting recursively
        const processFormat = (input: string, base: number): string => {
            const at = (offset: number) => spans ? base + width(input.slice(0, offset)) : 0;
            // Fast path: if no formatting characters, just escape and return
            if (!ScrapboxFormatter.hasFormatting(input)) {
                plain(input, base);
                return this.escapeHtml(input);
            }

            // Code (do not recursively process inside code)
            // Processed before bold/italic to ensure code spans are captured verbatim
            if (input.includes("`")) {
                input = input.replace(ScrapboxFormatter.RX_HTML_CODE, (match, content, offset) => {
                    plain(content, at(offset + 1));
                    const html = `<code>${this.escapeHtml(content)}</code>`;
                    return createPlaceholder(html, match);
                });
            }

            // Bold - process first, then recursively process content
            // This ensures nested formatting within bold is processed correctly
            const boldMatches = ScrapboxFormatter.matchBalancedBold(input);
            // Optimization: Use a single pass string builder instead of repeated substring/concatenation O(N^2)
            if (boldMatches.length > 0) {
                let result = "";
                let lastIndex = 0;
                for (const match of boldMatches) {
                    result += input.substring(lastIndex, match.start);
                    // Recursively process internal content too
                    const html = `<strong>${processFormat(match.content, at(match.start + 2))}</strong>`;
                    const placeholder = createPlaceholder(html, input.slice(match.start, match.end));
                    result += placeholder;
                    lastIndex = match.end;
                }
                result += input.substring(lastIndex);
                input = result;
            }

            // Italic - space required: [/ text]
            // Match considering balance
            const italicMatches = ScrapboxFormatter.matchBalancedItalic(input);
            // Optimization: Use a single pass string builder
            if (italicMatches.length > 0) {
                let result = "";
                let lastIndex = 0;
                for (const match of italicMatches) {
                    result += input.substring(lastIndex, match.start);
                    // Recursively process internal content too
                    const html = `<em>${processFormat(match.content, at(match.start + 3))}</em>`;
                    const placeholder = createPlaceholder(html, input.slice(match.start, match.end));
                    result += placeholder;
                    lastIndex = match.end;
                }
                result += input.substring(lastIndex);
                input = result;
            }

            // Project internal link - no space: [/project/page] or [/page]
            // Match only if there is no space after slash
            if (input.includes("[/")) {
                input = input.replace(ScrapboxFormatter.RX_HTML_PROJECT_LINK, (match, path, offset) => {
                    plain(path, at(offset + 2));
                    // Split path to get project name and page name
                    const parts = path.split("/").filter((p: string) => p);
                    let html: string;
                    if (parts.length >= 2) {
                        const projectName = parts[0];
                        const pageName = parts.slice(1).join("/");

                        // Add class for page existence check
                        let existsClass;
                        try {
                            existsClass = this.checkPageExists(pageName, projectName)
                                ? "page-exists"
                                : "page-not-exists";
                        } catch {
                            // In case of any error in checkPageExists, default to page-not-exists
                            existsClass = "page-not-exists";
                        }

                        // Use LinkPreview component
                        html = `<span class="link-preview-wrapper"><a href="/${
                            this.encodeUrlPathSegment(path)
                        }" class="internal-link project-link ${existsClass}" data-project="${
                            this.escapeHtml(projectName)
                        }" data-page="${this.escapeHtml(pageName)}">${this.escapeHtml(path)}</a></span>`;
                    } else {
                        // Case of single page name (project internal link)
                        const existsClass = this.checkPageExists(path) ? "page-exists" : "page-not-exists";
                        html = `<span class="link-preview-wrapper"><a href="/${
                            this.encodeUrlPathSegment(path)
                        }" class="internal-link ${existsClass}" data-page="${this.escapeHtml(path)}">${
                            this.escapeHtml(path)
                        }</a></span>`;
                    }
                    return createPlaceholder(html, match);
                });
            }

            // Strikethrough
            if (input.includes("[-")) {
                input = input.replace(ScrapboxFormatter.RX_HTML_STRIKETHROUGH, (match, content, offset) => {
                    const html = `<s>${processFormat(content, at(offset + 2))}</s>`;
                    return createPlaceholder(html, match);
                });
            }

            // External link (allow if label is whitespace only)
            if (input.includes("[http")) {
                input = input.replace(ScrapboxFormatter.RX_HTML_EXT_LINK, (match, url, label, offset) => {
                    const trimmedLabel = label?.trim();
                    const safeUrl = ScrapboxFormatter.sanitizeUrl(url);
                    const escapedUrl = this.escapeHtml(safeUrl);

                    if (ScrapboxFormatter.isImageUrl(safeUrl)) {
                        const altText = trimmedLabel ? this.escapeHtml(trimmedLabel) : escapedUrl;
                        const html = `<img src="${escapedUrl}" alt="${altText}" class="scrapbox-image" />`;
                        return createPlaceholder(html, match);
                    }

                    if (!trimmedLabel) plain(url, at(offset + 1));
                    const text = trimmedLabel
                        ? processFormat(trimmedLabel, at(offset + match.length - 1 - label.length))
                        : escapedUrl;
                    const html = `<a href="${escapedUrl}" target="_blank" rel="noopener noreferrer">${text}</a>`;
                    return createPlaceholder(html, match);
                });
            }

            // Bare URL (not in brackets)
            if (input.includes("http")) {
                input = input.replace(ScrapboxFormatter.RX_HTML_BARE_URL, (match, url, offset) => {
                    const safeUrl = ScrapboxFormatter.sanitizeUrl(url);
                    const escapedUrl = this.escapeHtml(safeUrl);

                    if (ScrapboxFormatter.isImageUrl(safeUrl)) {
                        const html = `<img src="${escapedUrl}" alt="${escapedUrl}" class="scrapbox-image" />`;
                        return createPlaceholder(html, match);
                    }

                    plain(url, at(offset));
                    const html = `<a href="${escapedUrl}" target="_blank" rel="noopener noreferrer">${escapedUrl}</a>`;
                    return createPlaceholder(html, match);
                });
            }

            // Project internal links processed above

            // Normal internal links - must be processed after external links
            // [text] format where text does not contain [ or ]
            if (input.includes("[")) {
                input = input.replace(ScrapboxFormatter.RX_HTML_INT_LINK, (match, text, offset) => {
                    // Ignore checkboxes
                    if (text === " " || text === "x") return match;
                    plain(text, at(offset + 1));

                    // Fallback for project links with spaces that RX_HTML_PROJECT_LINK missed
                    if (text.startsWith("/")) {
                        const parts = text.split("/").filter((p: string) => p);
                        if (parts.length >= 2) {
                            const projectName = parts[0];
                            const pageName = parts.slice(1).join("/");
                            let existsClass;
                            try {
                                existsClass = this.checkPageExists(pageName, projectName)
                                    ? "page-exists"
                                    : "page-not-exists";
                            } catch {
                                existsClass = "page-not-exists";
                            }
                            const html = `<span class="link-preview-wrapper"><a href="/${
                                this.encodeUrlPathSegment(text.slice(1)) // Remove leading slash for encoding because encodeUrlPathSegment preserves slashes but we prepend a slash anyway in the template
                            }" class="internal-link project-link ${existsClass}" data-project="${
                                this.escapeHtml(projectName)
                            }" data-page="${this.escapeHtml(pageName)}">${this.escapeHtml(text)}</a></span>`;
                            return createPlaceholder(html, match);
                        } else {
                            const existsClass = this.checkPageExists(text) ? "page-exists" : "page-not-exists";
                            const html = `<span class="link-preview-wrapper"><a href="/${
                                this.encodeUrlPathSegment(text.slice(1))
                            }" class="internal-link ${existsClass}" data-page="${this.escapeHtml(text)}">${
                                this.escapeHtml(text)
                            }</a></span>`;
                            return createPlaceholder(html, match);
                        }
                    }

                    // Add class for page existence check
                    const existsClass = this.checkPageExists(text) ? "page-exists" : "page-not-exists";

                    const projectPrefix = this.getProjectPrefix();

                    // Use LinkPreview component
                    const html = `<span class="link-preview-wrapper"><a href="${projectPrefix}/${
                        this.encodeUrlPathSegment(text)
                    }" class="internal-link ${existsClass}" data-page="${this.escapeHtml(text)}">${
                        this.escapeHtml(text)
                    }</a></span>`;
                    return createPlaceholder(html, match);
                });
            }

            plain(input, base);
            // Escape plain text parts
            input = this.escapeHtml(input);

            // Restore placeholders to HTML tags
            // Process recursively to correctly restore nested placeholders
            let previousInput = "";
            while (input !== previousInput && input.includes("\x01HTML_")) {
                previousInput = input;
                input = input.replace(ScrapboxFormatter.RX_PLACEHOLDER, (match) => {
                    return globalPlaceholders.get(match) || match;
                });
            }

            return input;
        };

        // Function to process line by line
        const processLines = (lines: string[]): string => {
            let result = "";

            let next = 0;
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i];
                const base = spans ? prefix + width(tempText.slice(0, next)) : 0;
                next += line.length;
                next += tempText[next] === "\r" ? 2 : 1;

                // Quote
                const quoteMatch = line.match(/^>\s(.*?)$/);
                if (quoteMatch) {
                    result += `<blockquote>${processFormat(quoteMatch[1], base + 2)}</blockquote>`;
                    continue;
                }

                // Normal text - process formatting syntax
                result += processFormat(line, base);

                // Add newline if not the last line
                if (i < lines.length - 1) {
                    result += "<br>";
                }
            }

            return result;
        };

        // Split into lines and process
        const lines = tempText.split(/\r?\n/);
        let result = processLines(lines);

        if (leadingCheckboxHtml) {
            result = leadingCheckboxHtml + result;
        }

        // Restore placeholders to actual underline tags
        underlinePlaceholders.forEach((content, index) => {
            const placeholder = `__UNDERLINE_${index}__`;
            result = result.replace(placeholder,
                `<u>${this.escapeHtml(processFormat(content, underlineOffsets[index] ?? 0))}</u>`);
        });

        if (searchQuery) {
            result = this.applySearchHighlight(result, searchQuery, options);
        }
        return result;
    }

    // Regex patterns for formatWithControlChars
    private static readonly RX_CTRL_CODE = /(`)(.*?)(`)/g;
    private static readonly RX_CTRL_STRIKE = /(\[)(-)(.*?)(\])/g;
    private static readonly RX_CTRL_UNDERLINE = /(&lt;u&gt;)(.*?)(&lt;\/u&gt;)/g;
    private static readonly RX_CTRL_ITALIC = /(\[)(\/)(\s+)(.*?)(\])/g;
    private static readonly RX_CTRL_PROJECT_LINK = /(\[\/)([^\s\]]+)(\])/g;
    private static readonly RX_CTRL_EXT_LINK = /(\[)(https?:\/\/[^\s\]]+)(?:\s+([^\]]+))?(\])/g;
    private static readonly RX_CTRL_INT_LINK = /(\[)([^[\]/-][^[\]]*?)(\])/g;
    private static readonly RX_CTRL_QUOTE = /(^>\s)(.*?)$/gm;

    /**
     * Apply formatting while displaying control characters (for when focused)
     * @param text Text to convert
     * @returns Text converted to HTML
     */
    static formatWithControlChars(text: string, searchQuery?: string, options?: SearchOptions): string {
        if (!text) return "";

        let html = this.escapeHtml(text);

        // Bold - match considering balance
        const boldMatches = this.matchBalancedBold(html);
        // Optimization: Use a single pass string builder
        if (boldMatches.length > 0) {
            let result = "";
            let lastIndex = 0;
            for (const match of boldMatches) {
                result += html.substring(lastIndex, match.start);
                const replacement = '<span class="control-char">[</span><span class="control-char">[</span>'
                    + `<strong>${match.content}</strong>`
                    + '<span class="control-char">]</span><span class="control-char">]</span>';
                result += replacement;
                lastIndex = match.end;
            }
            result += html.substring(lastIndex);
            html = result;
        }

        // Code
        html = html.replace(
            ScrapboxFormatter.RX_CTRL_CODE,
            '<span class="control-char">$1</span><code>$2</code><span class="control-char">$3</span>',
        );

        // Strikethrough
        html = html.replace(
            ScrapboxFormatter.RX_CTRL_STRIKE,
            '<span class="control-char">$1</span><span class="control-char">$2</span><s>$3</s><span class="control-char">$4</span>',
        );

        // Underline (HTML escaped version)
        html = html.replace(
            ScrapboxFormatter.RX_CTRL_UNDERLINE,
            '<span class="control-char">&lt;u&gt;</span><u>$2</u><span class="control-char">&lt;/u&gt;</span>',
        );

        // Italic - space required: [/ text]
        const italicMatches = this.matchBalancedItalic(html);
        if (italicMatches.length > 0) {
            let result = "";
            let lastIndex = 0;
            for (const match of italicMatches) {
                result += html.substring(lastIndex, match.start);
                const replacement = '<span class="control-char">[</span><span class="control-char">/</span> '
                    + `<em>${match.content}</em>`
                    + '<span class="control-char">]</span>';
                result += replacement;
                lastIndex = match.end;
            }
            result += html.substring(lastIndex);
            html = result;
        }

        // Project internal link - no space: [/project/page] or [/page]
        html = html.replace(
            ScrapboxFormatter.RX_CTRL_PROJECT_LINK,
            '<span class="control-char">$1</span>$2<span class="control-char">$3</span>',
        );

        // External link - display only control characters when cursor is present
        html = html.replace(
            ScrapboxFormatter.RX_CTRL_EXT_LINK,
            (match, open, url, label, close) => {
                const content = label ? `${url} ${label}` : url;
                return `<span class="control-char">${open}</span>${content}<span class="control-char">${close}</span>`;
            },
        );

        // Normal internal link - display only control characters when cursor is present
        html = html.replace(
            ScrapboxFormatter.RX_CTRL_INT_LINK,
            (match, p1, p2, p3) => {
                if (p2 === " " || p2 === "x") return match;
                return `<span class="control-char">${p1}</span>${p2}<span class="control-char">${p3}</span>`;
            },
        );

        // Quote
        html = html.replace(
            ScrapboxFormatter.RX_CTRL_QUOTE,
            '<span class="control-char">$1</span><blockquote>$2</blockquote>',
        );

        // Checkboxes - display only control characters when cursor is present
        html = html.replace(
            /^(\s*)(\[[ x]\]\s)(.*)$/,
            '$1<span class="control-char">$2</span>$3',
        );

        if (searchQuery) {
            html = this.applySearchHighlight(html, searchQuery, options);
        }
        return html;
    }

    /**
     * Function to match bold considering bracket balance (for formatWithControlChars)
     */
    private static matchBalancedBold(text: string): Array<{ start: number; end: number; content: string; }> {
        // Fast path
        if (!text.includes("[[")) return [];

        const matches: Array<{ start: number; end: number; content: string; }> = [];
        let i = 0;
        while (i < text.length - 1) {
            if (text[i] === "[" && text[i + 1] === "[") {
                // Found start of bold
                let boldDepth = 1; // Nesting level of [[...]]
                const startContent = i + 2;
                let j = i + 2;

                while (j < text.length && boldDepth > 0) {
                    if (j < text.length - 1 && text[j] === "[" && text[j + 1] === "[") {
                        // Start of nested bold
                        boldDepth++;
                        j += 2;
                    } else if (j < text.length - 1 && text[j] === "]" && text[j + 1] === "]") {
                        // Potential end of bold
                        boldDepth--;
                        if (boldDepth === 0) {
                            // Match complete
                            matches.push({
                                start: i,
                                end: j + 2,
                                content: text.substring(startContent, j),
                            });
                            i = j + 2;
                            break;
                        } else {
                            j += 2;
                        }
                    } else if (text[j] === "[" && (j + 1 >= text.length || text[j + 1] !== "[")) {
                        // Found single [ (start of internal link, etc.)
                        // Look for corresponding ]
                        j++;
                        let bracketDepth = 1;
                        while (j < text.length && bracketDepth > 0) {
                            if (text[j] === "[" && (j + 1 >= text.length || text[j + 1] !== "[")) {
                                // Single [ (nested internal link, etc.)
                                bracketDepth++;
                                j++;
                            } else if (text[j] === "]") {
                                // Found ]
                                bracketDepth--;
                                j++;
                                if (bracketDepth === 0) {
                                    break;
                                }
                            } else {
                                j++;
                            }
                        }
                    } else {
                        j++;
                    }
                }

                if (boldDepth > 0) {
                    // Move to next character if no match
                    i++;
                }
            } else {
                i++;
            }
        }
        return matches;
    }

    // Cache compiled regexes
    private static readonly HAS_FORMATTING_PATTERN = new RegExp(
        [
            /\[\[(.*?)\]\]/.source, // Bold
            /\[\/(.*?)\]/.source, // Italic or Project link
            /\[-(.*?)\]/.source, // Strikethrough
            /`(.*?)`/.source, // Code
            /<u>(.*?)<\/u>/.source, // Underline
            /\[(https?:\/\/[^\s\]]+)(?:\s+[^\]]+)?\]/.source, // External link
            /(?<!\[)https?:\/\/[^\s\]]+/.source, // Bare URL
            /\[([^[\]/][^[\]]*?)\]/.source, // Internal link
            /^>\s(.*?)$/m.source, // Quote
            /^\s*\[[ x]\]\s/.source, // Checkbox
        ].join("|"),
        "m",
    );

    /**
     * Check if text contains Scrapbox syntax formatting
     * @param text Text to check
     * @returns Returns true if formatting is present
     */
    static hasFormatting(text: string): boolean {
        if (!text) return false;

        // Fast path: check for format triggers
        // Most items are plain text, so this avoids expensive regex execution
        const mightHaveFormat = text.includes("[")
            || text.includes("`")
            || text.includes("<")
            || text.includes(">")
            || text.includes("http");

        if (!mightHaveFormat) return false;

        return ScrapboxFormatter.HAS_FORMATTING_PATTERN.test(text);
    }

    /**
     * Get current project URL prefix
     * Use default value "Untitled Project" in test environment
     */
    private static getProjectPrefix(): string {
        if (typeof window !== "undefined") {
            // Prefer the project name segment already present in the current URL:
            // it is the name the user actually navigated with. store.project.title
            // can be stale, or for projects whose Yjs metadata never had a title
            // set, corrupted with a raw container UUID.
            const pathProjectName = window.location?.pathname?.split("/")[1];
            if (pathProjectName) {
                return "/" + pathProjectName;
            }
            if (store?.project?.title) {
                return "/" + encodeURIComponent(store.project.title);
            }
            // For test environment, return default project prefix
            // This is needed because unit tests don't set up the full store
            if (
                typeof window.localStorage !== "undefined"
                && (window.localStorage.getItem("VITE_IS_TEST") === "true"
                    || window.localStorage.getItem("VITE_E2E_TEST") === "true")
            ) {
                return "/Untitled%20Project";
            }
        }
        return "";
    }

    /**
     * Check if page exists
     * @param pageName Page name
     * @param projectName Project name (optional)
     * @returns Returns true if page exists
     */
    static checkPageExists(pageName: string, projectName?: string): boolean {
        // Implementation note: This method only works on the client side
        if (typeof window === "undefined") return true;

        try {
            if (!store || !store.pages) return false;

            // Get current project
            const currentProject = store.project;
            if (!currentProject) return false;

            // If project name is specified, check if it matches current project
            if (projectName && currentProject.title !== projectName) {
                // Cannot check pages in other projects, so assume they don't exist
                return false;
            }

            // Use the O(1) page existence check if available
            if (typeof store.pageExists === "function") {
                return store.pageExists(pageName);
            }

            // Fallback: Search for page with matching name (O(N))
            if (store.pages?.current) {
                const targetName = pageName.toLowerCase();
                for (const page of iterateItems(store.pages.current)) {
                    // Ensure page.text is a string before calling toLowerCase
                    const pageText = String(page?.text ?? "");
                    if (pageText.toLowerCase() === targetName) {
                        return true;
                    }
                }
            }

            return false;
        } catch {
            // If there's an error, assume the page doesn't exist
            return false;
        }
    }
}

// Make globally accessible (for access in test environment)
if (typeof window !== "undefined" && import.meta.env.MODE !== "production") {
    (window as Window & typeof globalThis & { ScrapboxFormatter?: typeof ScrapboxFormatter; }).ScrapboxFormatter =
        ScrapboxFormatter;
}
