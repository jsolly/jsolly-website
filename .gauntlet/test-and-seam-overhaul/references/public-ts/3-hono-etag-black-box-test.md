# Theme 3: Black-box HTTP handler test (Hono `etag` conditional GETs)

Source: <https://github.com/honojs/hono/blob/f6e5ce1473781ffa1fa245c78c4767a78988515c/src/middleware/etag/index.test.ts> (`honojs/hono` at commit `f6e5ce1473781ffa1fa245c78c4767a78988515c`, lines L221-L286).

Craft: Each scenario builds a fresh app, drives it only through `app.request(url, init)` with a real `Request`, and asserts on the public `Response` (status, headers, body), with no globals stubbed, no private state peeked at, and RFC edge cases (lists, OWS, `*`) spelled out as data.

```ts
  it('Should handle conditional GETs', async () => {
    const app = new Hono()
    app.use('/etag/*', etag())
    app.get('/etag/ghi', (c) =>
      c.text('Hono is great', 200, {
        'cache-control': 'public, max-age=120',
        date: 'Mon, Feb 27 2023 12:08:36 GMT',
        expires: 'Mon, Feb 27 2023 12:10:36 GMT',
        server: 'Upstream 1.2',
        vary: 'Accept-Language',
      })
    )

    // unconditional GET
    let res = await app.request('http://localhost/etag/ghi')
    expect(res.status).toBe(200)
    expect(res.headers.get('ETag')).not.toBeFalsy()
    const etagHeaderValue = res.headers.get('ETag') || ''

    // conditional GET with the wrong ETag:
    res = await app.request('http://localhost/etag/ghi', {
      headers: {
        'If-None-Match': '"not the right etag"',
      },
    })
    expect(res.status).toBe(200)

    // conditional GET with matching ETag:
    res = await app.request('http://localhost/etag/ghi', {
      headers: {
        'If-None-Match': etagHeaderValue,
      },
    })
    expect(res.status).toBe(304)
    expect(res.headers.get('Etag')).toBe(etagHeaderValue)
    expect(await res.text()).toBe('')
    expect(res.headers.get('cache-control')).toBe('public, max-age=120')
    expect(res.headers.get('date')).toBe('Mon, Feb 27 2023 12:08:36 GMT')
    expect(res.headers.get('expires')).toBe('Mon, Feb 27 2023 12:10:36 GMT')
    expect(res.headers.get('server')).toBeFalsy()
    expect(res.headers.get('vary')).toBe('Accept-Language')

    // conditional GET with matching ETag among list:
    res = await app.request('http://localhost/etag/ghi', {
      headers: {
        'If-None-Match': `"mismatch 1", ${etagHeaderValue}, "mismatch 2"`,
      },
    })
    expect(res.status).toBe(304)

    // conditional GET with matching ETag among list, OWS before the comma (RFC 9110):
    res = await app.request('http://localhost/etag/ghi', {
      headers: {
        'If-None-Match': `"mismatch 1", ${etagHeaderValue} , "mismatch 2"`,
      },
    })
    expect(res.status).toBe(304)

    // conditional GET with `*` wildcard:
    res = await app.request('http://localhost/etag/ghi', {
      headers: {
        'If-None-Match': '*',
      },
    })
    expect(res.status).toBe(304)
  })
```
