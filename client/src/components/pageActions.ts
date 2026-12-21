// Match the outline's existing phone layout through 768px.
export const desktopPageQuery = "(min-width: 769px)";

export interface PageActions {
    demo: boolean;
    searching: boolean;
    toggleSearch: () => void;
}
