# Client error reporting

Browser failures on `www.jsolly.com` page John through shared-infra's alert
pipeline. A visit that has no error sends nothing.

```text
browser reportError(category)
  -> POST /api/client-error/        (Vercel production function)
  -> PutLogEvents                   (Vercel OIDC -> jsolly-website-client-errors role)
  -> /jsolly-website/client-errors  (log stream vercel, 30-day retention)
       |
       +-> metric filter { $.level = "error" } -> jsolly-website/ClientErrorLogCount
       |     -> alarm jsolly-website-client-errors (>= 5 in one hour; ALARM and OK)
       |     -> shared-infra topic -> enricher -> plaintext email
       |
       +-> daily Grok Bot routine "jsolly-website client errors to Todoist" (~08:00 ET)
             -> Todoist project jsolly/jsolly-website (Ready, no due date)
```

## What leaves the browser

A report names a fixed category from `src/lib/error-categories.ts` and the
page's pathname. When the failure carried a cause, the browser also sends a
sanitized `causeName`, a `causeMessage` of at most 180 characters with URL
query strings and emails removed, a same-origin `source` path, `line` and
`column` when the browser reported them, and the page `release` from
`#site-update-notice` when that notice is present. At most three attempts per
page load are sent, with no retry. Recipe update failures share one attempt
across their registration, download, worker version, network check, activation
and library-update categories. The first failure keeps its specific category;
later failures in that family do not add reports. Older installed documents
can still send the generic `recipe-update` category, or a category and page
alone. The receiver accepts a category only from that vocabulary, plus the
production sanity check's fixed `forwarding-probe` (see Forwarding liveness),
and a page only from the build's route manifest. Query strings, fragments,
cookies, saved settings, form contents, full stack traces, IP addresses and
visitor identifiers never reach CloudWatch.

A known crawler sends nothing, whatever fails. Between December 8 and 26, 2026
all ten `client-runtime` reports came from Applebot, Googlebot and
OAI-SearchBot. `Claude-Agent` is not treated as a crawler: a failure it meets
is a real report. The receiver stores a truncated User-Agent and a coarse
`client` class (`browser` or `automated`) from that header, so a later report
shows whether a normal reader or an automated browser sent it.

`recipe-browse` leaves out one case: an installed app that opens on an older
release, whose summary library answers 404 because the newer deployment no
longer serves it. The library shows "This recipe library version is no longer
available" with **Check for update**, and the app's own update notice follows.
Production sanity loads more recipes on the live release, so a missing library
of its own still fails that check.

`recipe-offline` leaves out one case too: a page opened right after a release,
before the reader updates the recipe app. The installed worker serves the
release before it and refuses to save the newer recipe, so the page asks the
reader to choose **Update and reload** instead of reporting a failure.

Recipe registration is classified in the browser before that boundary, and
only after `register()` rejects, so the check is not part of recipe startup.
`classifyRegistrationFailure` does not report a refusal the browser raises
because the device is offline, service workers are denied or unsupported, the
document is prerendered or unloading, or storage is full. The page still shows the offline status. Registration waits
until a prerendered document is activated, so that case does not call
`register()` at all. A failure that means the worker itself is broken (an HTTP
status, a redirect, a MIME type, evaluation, TLS, or a scope other than
`/recipes/`) is posted as `causeName` (the DOMException name) and `causeCode`
(a short code this repository owns), plus the page `release` when the
document names one. The receiver expands that code to
`causeMessage`, including the HTTP status or MIME type when the browser
reported one, and rejects any other extra field or sentence. An unrecognized
failure is reported with its name and the fixed sentence "Unrecognized service
worker registration failure." A previously installed page that still sends
`recipe-update-registration` alone is acknowledged and not written, so those
opaque reports no longer page the alarm. A recorded registration error looks
like this:

```json
{"level":"error","message":"Client error reported on /recipes/","context":{"category":"recipe-update-registration","page":"/recipes/","causeName":"TypeError","causeMessage":"Service worker script returned HTTP 404."},"error":{"name":"recipe-update-registration","message":"Recipe offline registration failed. TypeError: Service worker script returned HTTP 404."}}
```

## Receiver behavior

`api/client-error.ts` validates the report, then writes one structured line. An
error report takes this shape; the forwarding probe writes the `info` line shown
under Forwarding liveness instead. Older pages that still send only a category
and page are accepted; the receiver still adds User-Agent, client class and
deployment when those are available:

```json
{"level":"error","message":"Client error reported on /recipes/lemon-salmon-and-asparagus/","context":{"category":"client-runtime","page":"/recipes/lemon-salmon-and-asparagus/","causeName":"TypeError","causeMessage":"Cannot read properties of undefined (reading 'servings')","source":"/_astro/RecipePage.abcd1234.js","line":120,"column":18,"release":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","userAgent":"Mozilla/5.0 ... Claude-Agent/1.0","client":"automated","deployment":"dpl_example"},"error":{"name":"client-runtime","message":"A client script failed. TypeError: Cannot read properties of undefined (reading 'servings')"}}
```

shared-infra's enricher reads `message` and `error` into the email's `error:`
line and finds the log group from the alarm's metric filter. If the write fails,
or CloudWatch accepts the call but drops the event, the function answers `502`
and logs `client-error-forward-failed` with the validated report and only the
error's name, code and HTTP status. Each AWS request is bounded (1 s connect,
2 s request); the credential exchange may retry once and the write never does,
so one report is never written twice. The whole forward ends after 8 s, inside
the function's 10 s limit, so a stall becomes a logged `502` instead of a
killed invocation.

## Forwarding liveness

Healthy visits send nothing, so silence cannot show that forwarding broke. The
Production sanity workflow therefore posts one `forwarding-probe` report after each
production deployment and daily, from `tests/sanity/sanity-on-live-site.test.ts`,
and fails unless it answers `204`. The receiver writes the probe as an `info`
line (`{"level":"info","message":"Production sanity check verified client-error
forwarding.",...}`), so the `{ $.level = "error" }` metric filter and the alarm
never count it, and the browser reporter cannot send it.

The probe starts at the receiver, so the browser half has its own check:
`tests/site/error-reporting.test.ts` serves the built site under
`https://www.jsolly.com`, raises an uncaught error on a page and requires the
browser to post its category, pathname and sanitized cause to
`/api/client-error/`. A Claude-Agent user agent still sends that report.

A broken path (Vercel OIDC disabled or switched to the Global issuer, role trust
drift, a deleted stream, an SDK regression) therefore fails that run and shows as
`502` responses and `client-error-forward-failed` lines in the Vercel runtime
logs. The release process waits on the post-deployment run. The daily and manual
runs report to shared-infra's scheduled checks: when the report reaches CloudWatch,
a failed run emails John through the shared error alarm, and a daily run that
stops arriving emails him after about 30 hours through the check's heartbeat
alarm. [shared-infra fields → Coverage](shared-infra.md#coverage) lists what that
leaves uncovered.
The probe proves the write path only. It cannot show that the metric filter or
the alarm still work, because it is deliberately never counted.

Credentials come from Vercel OIDC (team issuer) through
`@vercel/oidc-aws-credentials-provider`. The project must keep **Secure backend
access with OIDC federation** enabled with the **Team** issuer. The role trusts
only `owner:jsollys-projects:project:jsolly-website:environment:production` and
can only `PutLogEvents` on the one stream. Preview deployments cannot assume
it.

## Ingestion limits

`config/security/client-error-limits.json` owns the SDK rule IDs and timeout. The endpoint
validates its fixed payload before `client-error-admission.ts` checks shared
Vercel Firewall counters. No visitor headers or IP addresses leave the receiver
through the SDK. The calls use a fixed first-party host, server-selected keys and
500 ms deadlines. A production Secret named `RATE_LIMIT_SECRET` supplies at
least 32 characters of server-only entropy. The SDK reads it natively and
appends a SHA-256 of the key and the Secret to each counter key, so the raw
Secret never enters SDK request headers. The SDK silently hashes with an empty
string when the Secret is unset, so the receiver checks it first: without it
the receiver answers `503` before any SDK or CloudWatch call. Keep the Secret
out of the browser and repository; no public counter request can predict these
bucket keys from category names or page URLs alone.

- The edge rule matches only production POSTs to `/api/client-error` and
  `/api/client-error/` on `www.jsolly.com`, with 60 requests per minute per IP.
- The SDK `client-error-ingestion` rule caps accepted reports at 120 per minute,
  shared across source IPs and function instances within a region.
- The SDK `client-error-duplicate` rule permits one error for each category/page
  pair per minute. Repeated reports answer `204` without a CloudWatch write.
- The info-level production probe skips duplicate suppression so `204` still
  proves a new write. Probes consume the same ingestion budget as browser errors.

An exhausted ingestion budget answers `429` with `Retry-After: 60` without
writing to CloudWatch. A missing rule, blocked SDK call, timeout, missing
rate-limit secret, or provider error answers `503` with the same retry header, skips
CloudWatch, and logs a structured `client-error-admission-unavailable` error to
the Vercel runtime log. The SDK also warns when a configured rule is missing.
Responses remain `no-store`. The browser reporter never retries automatically.
The two bounded SDK calls add at most one second before the sink's existing
8-second forwarding deadline, within the function's 10-second maximum. Do not
flood the production receiver to test limits; no automated test covers denial or
duplicate cases.

Counters are distributed by Vercel, not kept in function memory. They are
per-region fixed windows, so they are not a strict worldwide billing cap and a
boundary between windows permits a burst. Public reports remain unauthenticated:
Origin validation is not proof that a failure occurred. A sustained attacker can
still consume the budget or submit false errors within it. Use the browser sanity check
and server-side diagnostics to investigate an alert.

## Threshold

The alarm fires at five or more reports in a trailing one-hour window, chosen by
John on 2026-10-31. Ingestion now counts at most one report per category/page per
minute within each region. Five distinct minute windows can still trigger the
alarm during a sustained regression. An isolated failure should not email.
A forged breach can still hold the alarm in ALARM and mask a later transition;
rate limits bound ingestion, not the truth of public telemetry.

The daily routine covers errors below this alarm threshold
([How errors reach Todoist](#how-errors-reach-todoist)).

## How errors reach Todoist

A daily Grok Bot routine, `jsolly-website client errors to Todoist`, runs around
08:00 ET. It reads `/jsolly-website/client-errors` for lines with
`level = "error"`. It skips `recipe-update-download`, which is indistinguishable
from a visitor navigating away, and `forwarding-probe`.

It deduplicates by `(category, page)` against open tasks in the Todoist project
`jsolly/jsolly-website`. A new pair is filed in `Ready` with no due date. A pair
that already has an open task gets a comment on that task.

The routine exists because the alarm, five or more reports in one hour, misses
isolated errors. Twelve errors over ten days produced zero alarms.

Never store Todoist API keys in Vercel or Railway. External routines read
CloudWatch.

## Infrastructure

`config/aws/client-errors/template.json` defines the stack
`jsolly-website-client-errors` in account `730335616323`, region `us-east-1`.
Native `DeletionPolicy: Retain` / `UpdateReplacePolicy: Retain` on the log group
and stream plus stack termination protection guard against accidental deletion, and
`cfn-lint` validates the template in CI; `src/lib/client-error-sink.ts`
holds the matching runtime role, log group and log stream names. Vercel releases do not deploy this
stack.

Two prerequisites live in shared-infra and must be applied first:

- `VercelOidcProvider` (`oidc.vercel.com/jsollys-projects`), the account's
  single Vercel issuer.
- Enricher discovery through `DescribeMetricFilters`, so this non-Lambda log group
  enriches.

John created the stack on 31 October 2026 from merge SHA `824a5ee`
(`InfraDeployCommit`), with termination protection enabled, and a
report from `https://www.jsolly.com/` answered `204`. If the stack is ever
missing, every report answers `502` and appears in the Vercel runtime logs as
`client-error-forward-failed`.

## Create the stack

John creates the stack in **AWS CloudShell** with its existing administrator
session, after shared-infra's infra deploy and after the website PR merges, from
the exact reviewed merge SHA on `main`. Give him one command at a time and wait
for its result. Supply literal values; do not rely on shell variables from an
earlier command.

1. In Vercel, open project `jsolly-website` → Settings → Security and confirm
   **Secure backend access with OIDC federation** is enabled with the **Team**
   issuer. The role trusts only Team-issuer tokens.
2. Download `config/aws/client-errors/template.json`
   from the exact reviewed merge SHA on GitHub into CloudShell.
3. Confirm the caller is account `730335616323`, region `us-east-1`, that
   `jsolly-website-client-errors` does not yet exist, and that the
   `oidc.vercel.com/jsollys-projects` provider does.
4. Create a **CREATE** change set with `--capabilities CAPABILITY_NAMED_IAM`,
   tag `Project=jsolly-website` and `InfraDeployCommit=<merge SHA>`.
5. Inspect the change set: exactly the five resources in the template, all
   `Add`. Reject anything else.
6. Execute it, wait for `stack-create-complete`, then enable termination
   protection.
7. Read back the stack status, termination protection and outputs.

## Verify end to end

After the stack exists, send one deliberate report from a browser on
`https://www.jsolly.com/`:

```js
fetch("/api/client-error/", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ category: "client-runtime", page: "/", causeName: "Error", causeMessage: "deliberate report" }) }).then((r) => r.status)
```

Expect `204`, then a line in `/jsolly-website/client-errors`. Five such reports,
each in a different minute (a repeat within a minute answers `204` but is not
written), within an hour must produce an enriched ALARM email whose `log-group:` line is
`/jsolly-website/client-errors`, followed by an OK email an hour later. A `502`
means the write failed; read the Vercel runtime log's error name, code and
status.
