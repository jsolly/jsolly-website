# Theme 7: Hermetic test with an injected fake instead of global stubs (Hono `toSSG` with a fake `FileSystemModule`)

Source: <https://github.com/honojs/hono/blob/f6e5ce1473781ffa1fa245c78c4767a78988515c/src/helper/ssg/ssg.test.tsx> (`honojs/hono` at commit `f6e5ce1473781ffa1fa245c78c4767a78988515c`, lines L112-L200).

Craft: Each test hands the build entry a typed in-memory `FileSystemModule` fake (recording writes or rejecting with an injected error) and asserts only on the returned `ToSSGResult` and the fake's observed calls, so no real disk, `process.cwd()`, `vi.mock` of `fs` or global state is involved, and the path-traversal cases prove nothing was written.

```ts
  it('Should correctly generate static HTML files for Hono routes', async () => {
    const writtenFiles: Record<string, string> = {}
    const fsMock: FileSystemModule = {
      writeFile: (path, data) => {
        writtenFiles[path] = typeof data === 'string' ? data : data.toString()
        return Promise.resolve()
      },
      mkdir: vi.fn(() => Promise.resolve()),
    }

    const result = await toSSG(app, fsMock, { dir: './static' })

    for (const postParam of postParams) {
      const html = writtenFiles[`static/post/${postParam.post}.html`]
      expect(html).toBe(`<h1>${postParam.post}</h1>`)
    }

    for (let i = 1; i <= 3; i++) {
      const html = writtenFiles[`static/user/${i}.html`]
      expect(html).toBe(`<h1>${i}</h1>`)
    }

    expect(result.files.length).toBe(10)
    expect(fsMock.mkdir).toHaveBeenCalledWith(expect.any(String), {
      recursive: true,
    })
  })

  it('Should handle file system errors correctly in saveContentToFiles', async () => {
    const fsMock: FileSystemModule = {
      writeFile: vi.fn(() => Promise.reject(new Error('Write error'))),
      mkdir: vi.fn(() => Promise.resolve()),
    }

    const result = await toSSG(app, fsMock, { dir: './static' })
    expect(result.success).toBe(false)
    expect(result.files).toStrictEqual([])
    expect(result.error?.message).toBe('Write error')
  })

  it('Should handle overall process errors correctly in toSSG', async () => {
    const fsMock: FileSystemModule = {
      writeFile: vi.fn(() => Promise.reject(new Error('Write error'))),
      mkdir: vi.fn(() => Promise.resolve()),
    }

    const result = await toSSG(app, fsMock, { dir: './static' })

    expect(result.success).toBe(false)
    expect(result.error).toBeDefined()
    expect(result.files).toStrictEqual([])
  })

  it('Should reject consecutive parent segments from ssgParams', async () => {
    const app = new Hono()
    app.get('/:id', ssgParams([{ id: 'a/b/../../../pwned' }]), (c) =>
      c.text('attacker-controlled-body')
    )
    const fsMock: FileSystemModule = {
      writeFile: vi.fn(() => Promise.resolve()),
      mkdir: vi.fn(() => Promise.resolve()),
    }

    const result = await toSSG(app, fsMock, { dir: './static' })

    expect(result.success).toBe(false)
    expect(result.files).toStrictEqual([])
    expect(result.error?.message).toContain('Path traversal detected')
    expect(fsMock.mkdir).not.toHaveBeenCalled()
    expect(fsMock.writeFile).not.toHaveBeenCalled()
  })

  it('Should generate files when dir is the current directory', async () => {
    const app = new Hono()
    app.get('/', (c) => c.html('Hello, World!'))
    app.get('/about/some', (c) => c.text('About Page 2tier'))
    const fsMock: FileSystemModule = {
      writeFile: vi.fn(() => Promise.resolve()),
      mkdir: vi.fn(() => Promise.resolve()),
    }

    const result = await toSSG(app, fsMock, { dir: '.' })

    expect(result.success).toBe(true)
    expect(result.files).toHaveLength(2)
    expect(fsMock.writeFile).toHaveBeenCalledWith('index.html', expect.any(String))
    expect(fsMock.writeFile).toHaveBeenCalledWith('about/some.txt', expect.any(String))
    expect(fsMock.mkdir).not.toHaveBeenCalledWith('', expect.anything())
  })
```
