import type { TextItemSearchMatch } from "../lib/search/unifiedSearch";

export class SearchHighlightStore {
    activeMatch = $state.raw<TextItemSearchMatch>();
    activeItemId = $derived(this.activeMatch?.itemId);
    searchQuery = $state("");
    isRegexMode = $state(false);
    isCaseSensitive = $state(false);
    isWholeWord = $state(false);
}

export const searchHighlightStore = new SearchHighlightStore();
