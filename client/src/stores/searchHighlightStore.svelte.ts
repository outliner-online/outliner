export class SearchHighlightStore {
    activeItemId = $state<string>();
    searchQuery = $state("");
    isRegexMode = $state(false);
    isCaseSensitive = $state(false);
    isWholeWord = $state(false);
}

export const searchHighlightStore = new SearchHighlightStore();
