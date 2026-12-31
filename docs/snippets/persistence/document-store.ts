// Stands in for the client of the database a persistence adapts. It isn't
// shown on the site.

export interface StoredWorkflowState {
  id: string
  version: number
  data: object
  key?: string
}

export interface DocumentStore {
  connect(): Promise<void>
  close(): Promise<void>
  destroy(): void
  createCollection(name: string, indexedFields: string[]): Promise<void>
  collectionExists(name: string): Promise<boolean>
  /**
   * Makes a field unique among the documents that have it
   */
  createUniqueIndex(collection: string, field: string): Promise<void>
  uniqueIndexExists(collection: string, field: string): Promise<boolean>
  find(
    collection: string,
    filter: Record<string, unknown>
  ): Promise<StoredWorkflowState[]>
  insert(collection: string, document: StoredWorkflowState): Promise<void>
  /**
   * @returns whether it was inserted, which it isn't if a unique index refuses it
   */
  insertIfUnique(
    collection: string,
    document: StoredWorkflowState
  ): Promise<boolean>
  /**
   * Removes a field from the documents that match a filter
   * @returns how many there were
   */
  removeField(
    collection: string,
    field: string,
    filter: Record<string, unknown>
  ): Promise<number>
  /**
   * Changes the given fields of the document with that id, and leaves its others as they are, only if it still has the
   * expected version
   * @returns whether the document was changed
   */
  updateIfVersion(
    collection: string,
    expectedVersion: number,
    changes: Omit<StoredWorkflowState, 'key'>
  ): Promise<boolean>
}

export declare const documentStore: DocumentStore
