# Theme 5: Build-tool entry with injected file system that fails loudly (Hono `toSSG` / `saveContentToFile`)

Source: <https://github.com/honojs/hono/blob/f6e5ce1473781ffa1fa245c78c4767a78988515c/src/helper/ssg/ssg.ts> (`honojs/hono` at commit `f6e5ce1473781ffa1fa245c78c4767a78988515c`, lines L29-L72, L296-L329).

Craft: The static-site generator writes only through an injected two-method `FileSystemModule`, keeps path computation pure (`generateFilePath`), and refuses any output path outside `outDir` by throwing (`ensureWithinOutDir`) before a single `mkdir`/`writeFile` runs.

Lead-only caveat (strip before blind judging): `ToSSGInterface` (not excerpted) types `app` as `Hono<any, any, any>` behind an eslint disable; our bar is zero `any`.

Lines 29-72:

```ts
/**
 * @experimental
 * `FileSystemModule` is an experimental feature.
 * The API might be changed.
 */
export interface FileSystemModule {
  writeFile(path: string, data: string | Uint8Array): Promise<void>
  mkdir(path: string, options: { recursive: boolean }): Promise<void | string>
}

/**
 * @experimental
 * `ToSSGResult` is an experimental feature.
 * The API might be changed.
 */
export interface ToSSGResult {
  success: boolean
  files: string[]
  error?: Error
}

const generateFilePath = (
  routePath: string,
  outDir: string,
  mimeType: string,
  extensionMap?: Record<string, string>
): string => {
  const extension = determineExtension(mimeType, extensionMap)

  let filePath: string
  if (routePath.endsWith(`.${extension}`)) {
    filePath = joinPaths(outDir, routePath)
  } else if (routePath === '/') {
    filePath = joinPaths(outDir, `index.${extension}`)
  } else if (routePath.endsWith('/')) {
    filePath = joinPaths(outDir, routePath, `index.${extension}`)
  } else {
    filePath = joinPaths(outDir, `${routePath}.${extension}`)
  }

  ensureWithinOutDir(outDir, filePath)

  return filePath
}
```

Lines 296-329:

```ts
/**
 * @experimental
 * `saveContentToFile` is an experimental feature.
 * The API might be changed.
 */
export const saveContentToFile = async (
  data: Promise<{ routePath: string; content: string | ArrayBuffer; mimeType: string } | undefined>,
  fsModule: FileSystemModule,
  outDir: string,
  extensionMap?: Record<string, string>,
  // Directories already created by the current run. It must not outlive the run:
  // the output may be removed between runs, and a stale entry would skip `mkdir`.
  createdDirs: Set<string> = new Set()
): Promise<string | undefined> => {
  const awaitedData = await data
  if (!awaitedData) {
    return
  }
  const { routePath, content, mimeType } = awaitedData
  const filePath = generateFilePath(routePath, outDir, mimeType, extensionMap)
  const dirPath = dirname(filePath)

  // `dirPath` is empty when outDir itself is the current directory
  if (dirPath !== '' && !createdDirs.has(dirPath)) {
    await fsModule.mkdir(dirPath, { recursive: true })
    createdDirs.add(dirPath)
  }
  if (typeof content === 'string') {
    await fsModule.writeFile(filePath, content)
  } else if (content instanceof ArrayBuffer) {
    await fsModule.writeFile(filePath, new Uint8Array(content))
  }
  return filePath
}
```
