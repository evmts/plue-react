/** Catalog read by the link check and its Smithers input declaration. */
export interface CatalogSource {
  label: string
  path?: string
  url?: string
}

export interface CatalogCard {
  name: string
  description: string
  diagram?: unknown
  sources: Array<CatalogSource>
}

export interface CatalogSection {
  key: string
  index: string
  title: string
  note: string
  items: Array<CatalogCard>
}

export interface Catalog {
  sections: Array<CatalogSection>
}

export const API_PAGES: string
export const USE_CASES: string
export const readCatalog: (html: string) => Catalog
export const linkedPaths: (catalog: Catalog) => Array<string>
