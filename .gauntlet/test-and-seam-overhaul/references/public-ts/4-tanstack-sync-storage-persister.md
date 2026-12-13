# Theme 4: Client-side persistence over an injected `Storage` (TanStack Query sync storage persister)

Source: <https://github.com/TanStack/query/blob/750e7b3168be8a943eac41f1ebe44e19b860567f/packages/query-sync-storage-persister/src/index.ts> (`TanStack/query` at commit `750e7b3168be8a943eac41f1ebe44e19b860567f`, lines L10-L42, L53-L108).

Craft: The persister depends on a three-method structural `Storage` interface (not `window.localStorage`), injects `serialize`/`deserialize`/`retry` policies, degrades to explicit no-ops when storage is absent, and turns quota errors into a typed retry loop instead of a silent catch.

Lead-only caveat (strip before blind judging): Upstream marks this package deprecated, uses one `error as Error` cast, and its `throttle` helper (not excerpted) takes `Array<any>`; our bar is zero `any` and zero casts.

Lines 10-42:

```ts
interface Storage {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
}

interface CreateSyncStoragePersisterOptions {
  /**
   * The storage client used for setting and retrieving items from cache.
   * For SSR pass in `undefined`. Note that window.localStorage can be
   * `null` in Android WebViews depending on how they are configured.
   */
  storage: Storage | undefined | null
  /** The key to use when storing the cache */
  key?: string
  /**
   * To avoid spamming,
   * pass a time in ms to throttle saving the cache to disk
   */
  throttleTime?: number
  /**
   * How to serialize the data to storage.
   * @default `JSON.stringify`
   */
  serialize?: (client: PersistedClient) => string
  /**
   * How to deserialize the data from storage.
   * @default `JSON.parse`
   */
  deserialize?: (cachedString: string) => PersistedClient

  retry?: PersistRetryer
}
```

Lines 53-108:

```ts
export function createSyncStoragePersister({
  storage,
  key = `REACT_QUERY_OFFLINE_CACHE`,
  throttleTime = 1000,
  serialize = JSON.stringify,
  deserialize = JSON.parse,
  retry,
}: CreateSyncStoragePersisterOptions): Persister {
  if (storage) {
    const trySave = (persistedClient: PersistedClient): Error | undefined => {
      try {
        storage.setItem(key, serialize(persistedClient))
        return
      } catch (error) {
        return error as Error
      }
    }
    return {
      persistClient: throttle((persistedClient) => {
        let client: PersistedClient | undefined = persistedClient
        let error = trySave(client)
        let errorCount = 0
        while (error && client) {
          errorCount++
          client = retry?.({
            persistedClient: client,
            error,
            errorCount,
          })

          if (client) {
            error = trySave(client)
          }
        }
      }, throttleTime),
      restoreClient: () => {
        const cacheString = storage.getItem(key)

        if (!cacheString) {
          return
        }

        return deserialize(cacheString)
      },
      removeClient: () => {
        storage.removeItem(key)
      },
    }
  }

  return {
    persistClient: noop,
    restoreClient: noop,
    removeClient: noop,
  }
}
```
