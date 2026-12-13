# Theme 2: Edge/HTTP middleware as request-to-response handling (Hono `etag`)

Source: <https://github.com/honojs/hono/blob/f6e5ce1473781ffa1fa245c78c4767a78988515c/src/middleware/etag/index.ts> (`honojs/hono` at commit `f6e5ce1473781ffa1fa245c78c4767a78988515c`, lines L78-L135).

Craft: A factory resolves options once (with an injectable `generateDigest` seam) and returns a middleware that reads only the request, awaits `next()`, and rewrites `c.res` to a spec-correct 304 using standard `Request`/`Response`/`Headers` objects with no ambient state.

Lead-only caveat (strip before blind judging): Two `as` casts (`c.res as Response`, a `ReadableStream` cast commented as a `deno publish` workaround) are tolerated upstream; our bar is zero.

```ts
export const etag = (options?: ETagOptions): MiddlewareHandler => {
  const retainedHeaders = new Set(
    (options?.retainedHeaders ?? RETAINED_304_HEADERS).map((header) => header.toLowerCase())
  )
  const weak = options?.weak ?? false
  const generator = initializeGenerator(options?.generateDigest)

  return async function etag(c, next) {
    const ifNoneMatch = c.req.header('If-None-Match') ?? null

    await next()

    if (
      !(c.req.method === 'GET' || c.req.method === 'HEAD' || c.req.method === 'QUERY') ||
      !c.res.ok
    ) {
      return
    }

    const res = c.res as Response
    let etag = res.headers.get('ETag')

    if (!etag) {
      if (!generator) {
        return
      }
      const hash = await generateDigest(
        // This type casing avoids the type error for `deno publish`
        res.clone().body as ReadableStream<Uint8Array<ArrayBuffer>>,
        generator
      )
      if (hash === null) {
        return
      }
      etag = weak ? `W/"${hash}"` : `"${hash}"`
    }

    const matched = ifNoneMatch === '*' || etagMatches(etag, ifNoneMatch)

    if (matched) {
      await res.body?.cancel()
      c.res = new Response(null, {
        status: 304,
        statusText: 'Not Modified',
        headers: {
          ETag: etag,
        },
      })
      for (const key of Array.from(c.res.headers.keys())) {
        if (!retainedHeaders.has(key.toLowerCase())) {
          c.res.headers.delete(key)
        }
      }
    } else {
      c.res.headers.set('ETag', etag)
    }
  }
}
```
