# Theme 1: Service-worker caching strategy core over an injected handler (Workbox `StaleWhileRevalidate`)

Source: <https://github.com/GoogleChrome/workbox/blob/4ea3138a120fd2c87389b54130e25f47e0fd7089/packages/workbox-strategies/src/StaleWhileRevalidate.ts> (`GoogleChrome/workbox` at commit `4ea3138a120fd2c87389b54130e25f47e0fd7089`, lines L64-L135).

Craft: The strategy's `_handle(request, handler)` is pure orchestration: every cache read, network fetch and lifetime extension goes through the injected `StrategyHandler`, so the stale-while-revalidate policy never touches `caches`, `fetch` or the `FetchEvent` directly and fails closed with a typed `no-response` error.

Lead-only caveat (strip before blind judging): Workbox keeps dev-only `process.env.NODE_ENV` logging branches and one commented `as Response | undefined` cast; do not copy those.

```ts
  /**
   * @private
   * @param {Request|string} request A request to run this strategy for.
   * @param {workbox-strategies.StrategyHandler} handler The event that
   *     triggered the request.
   * @return {Promise<Response>}
   */
  async _handle(request: Request, handler: StrategyHandler): Promise<Response> {
    const logs = [];

    if (process.env.NODE_ENV !== 'production') {
      assert!.isInstance(request, Request, {
        moduleName: 'workbox-strategies',
        className: this.constructor.name,
        funcName: 'handle',
        paramName: 'request',
      });
    }

    const fetchAndCachePromise = handler.fetchAndCachePut(request).catch(() => {
      // Swallow this error because a 'no-response' error will be thrown in
      // main handler return flow. This will be in the `waitUntil()` flow.
    });
    void handler.waitUntil(fetchAndCachePromise);

    let response = await handler.cacheMatch(request);

    let error;
    if (response) {
      if (process.env.NODE_ENV !== 'production') {
        logs.push(
          `Found a cached response in the '${this.cacheName}'` +
            ` cache. Will update with the network response in the background.`,
        );
      }
    } else {
      if (process.env.NODE_ENV !== 'production') {
        logs.push(
          `No response found in the '${this.cacheName}' cache. ` +
            `Will wait for the network response.`,
        );
      }
      try {
        // NOTE(philipwalton): Really annoying that we have to type cast here.
        // https://github.com/microsoft/TypeScript/issues/20006
        response = (await fetchAndCachePromise) as Response | undefined;
      } catch (err) {
        if (err instanceof Error) {
          error = err;
        }
      }
    }

    if (process.env.NODE_ENV !== 'production') {
      logger.groupCollapsed(
        messages.strategyStart(this.constructor.name, request),
      );
      for (const log of logs) {
        logger.log(log);
      }
      messages.printFinalResponse(response);
      logger.groupEnd();
    }

    if (!response) {
      throw new WorkboxError('no-response', {url: request.url, error});
    }
    return response;
  }
}

export {StaleWhileRevalidate};
```
