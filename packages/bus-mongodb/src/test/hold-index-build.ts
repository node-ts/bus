import { sleep } from '@node-ts/bus-core'
import { Collection, IndexSpecification, MongoClient } from 'mongodb'

/**
 * Begins building an index, and keeps MongoDB from finishing it
 * @returns lets it finish, and waits for that
 */
export const holdIndexBuild = async (
  client: MongoClient,
  databaseName: string,
  collectionName: string,
  keys: IndexSpecification,
  options: Parameters<Collection['createIndex']>[1] & { name: string }
): Promise<() => Promise<void>> => {
  const collection = client.db(databaseName).collection(collectionName)
  let count = 0
  const session = client.startSession()
  // A build only finishes once no transaction uses the collection, and one can begin while it reads the documents.
  // Read more of them if it was done before that.
  for (;;) {
    await collection.insertMany(
      Array.from({ length: 20_000 }, () => ({
        id: String(count),
        // An inbox record, for its unique index
        messageId: String(count++),
        version: 1,
        data: { pad: 'x'.repeat(100) }
      }))
    )
    let isDone = false
    const build = collection.createIndex(keys, options).finally(() => {
      isDone = true
    })
    const isListed = async () =>
      (await collection.listIndexes().toArray()).some(
        listed => listed.name === options.name
      )
    while (!isDone && !(await isListed())) {
      // Asks again at once, since a build is short
    }
    session.startTransaction()
    await collection.updateOne(
      { id: '0' },
      { $set: { version: 2 } },
      { session }
    )
    await sleep(300)
    if (!isDone) {
      return async () => {
        await session.abortTransaction()
        await session.endSession()
        await build
      }
    }
    await session.abortTransaction()
    await collection.dropIndex(options.name)
  }
}
