// Match the outline's existing phone layout through 768px.
export const phonePageQuery = "(max-width: 768px)";

export interface PageActions {
    demo: boolean;
    searching: boolean;
    toggleSearch: () => void;
}
