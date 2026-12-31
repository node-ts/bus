import { defineCommand, defineEvent } from '@node-ts/bus-messages'

/**
 * A file was uploaded to the document store
 */
export const DocumentUploaded = defineEvent(
  'my-app/documents/document-uploaded'
)<{ key: string }>()

/**
 * Read the contents of an uploaded document
 */
export const ReadDocument = defineCommand('my-app/documents/read-document')<{
  key: string
}>()

/**
 * The contents of an uploaded document were read
 */
export const DocumentRead = defineEvent('my-app/documents/document-read')<{
  key: string
}>()
