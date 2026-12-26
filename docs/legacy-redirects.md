# Legacy blog host operations

The blog and recipes now live at <https://www.jsolly.com/blog/> and
<https://www.jsolly.com/recipes/>. [awesome-blog](https://github.com/jsolly/awesome-blog)
was archived on October 9, 2026 after archive-notice PR703. Its public MIT history
remains available.

## Deployment and monitoring

Vercel project `blogthedata` (`prj_QxSNy3z51xOp295HUvPfDa1JY9h8`, team
`jsollys-projects`) is connected to `jsolly/jsolly-website`, production branch
`main`, Root Directory `legacy/blogthedata`. It serves `blogthedata.com`,
`www.blogthedata.com` and `blogthedata.vercel.app`. Never reconnect the archived source.

Auto-assign Custom Production Domains is off and stays off after the soak that
ended October 23, 2026, so a new deployment cannot take over the domains. Turning
it back on is John's decision.
A push builds this project only when something under `legacy/blogthedata`
changed since its last successful deployment, or when that deployment's commit is
missing from Vercel's shallow clone (`ignoreCommand`, written by
`npm run redirects:write`); Vercel cancels the other builds. New Git deployments
are staged. Verify a redirect edit on its staged URL before any separately
authorized promotion; a website release is not proof of legacy redirect promotion.
The intended website project is `jsolly-website`
(`prj_9irfTPLYZwwuC7YK0oB3bkc1QXtW`). Its Production sanity check selects the Vercel bot,
Production environment and `https://jsolly-website-` deployment URL prefix.

`.github/workflows/legacy-redirects.yml` runs daily and on manual dispatch from
`main`. It verifies the production domains' public redirects with
`monitoring/verify-blogthedata-cutover.ts`; the job log lists every failure. A
staged deployment never reaches those domains, so dispatch the workflow after a
promotion. `url-map.json` is the frozen redirect contract and `fragment-ids.json`
preserves headings; the inventory of old paths the map was built from
(`url-union.json`) is in Git history.
Their source freeze SHA is `6545bc279bb906ac6fdb53cb0e0d7946d0f5b4c9`. Keep legacy feed
IDs, case-sensitive paths and both retiring service workers unchanged.

C2 passed all 7,792 production checks on October 9, 2026. Double-slash probes
received a same-host 308 normalization followed by the expected 301 destination,
including the root, leading double slash and trailing double slash forms on all
three old hosts. `/wp-login.php` alone may return 403 with
`x-vercel-mitigated: deny` and no Location instead of 404, under John's exact-path
approval. Other 404 checks remain strict; no security protection was disabled.

The October cutover used `dpl_B8xPDJsxu9vkPmgLzxEU7JC8ycL8`,
<https://blogthedata-jas5p97oh-jsollys-projects.vercel.app>, from
`fa9249762c873fbb03a79600768a0b8c6c949a25`. Monitoring landed in
[PR106](https://github.com/jsolly/jsolly-website/pull/106), release
`834c8664d3b5e9db2da8829823a2da3f9de74070`; its
[legacy sample verification](https://github.com/jsolly/jsolly-website/actions/runs/37929163354)
and [exact website production smoke](https://github.com/jsolly/jsolly-website/actions/runs/37929227438)
passed. Website deploy success and legacy deployment success are distinct.

On November 26, 2026, deployment `dpl_FC3qyywL4TuiMgCtkcvvRr9TQWqH` from
[PR288](https://github.com/jsolly/jsolly-website/pull/288) was promoted to all
three legacy hosts. Its security contact file lists both custom domains as
canonical. All 1,467 staged checks passed before promotion, both custom domains
then served the reviewed file byte for byte, and the
[production redirect monitor](https://github.com/jsolly/jsolly-website/actions/runs/45855928762)
passed. For the current deployment, check the production domains in the
[blogthedata project](https://vercel.com/jsollys-projects/blogthedata).

## Recovery and retained resources

John chose on November 8, 2026 to let the original full-blog deployment expire under
the project's deployment retention, so Vercel Instant Rollback no longer offers a
full-blog recovery. blogthedata.com serves only redirects to jsolly.com. Recovery of
the old blog uses the retained resources below.

John keeps blogthedata.com indefinitely with auto-renew enabled, currently paid
through August 6, 2028. Keep Google/Bing verification DNS records. Google Change
of Address was filed October 9, 2026; both Bing properties are verified and the
destination sitemap submitted. Bing provided no Site Move control; John accepted
that evidence. The November 8, 2026 coverage review found no missing redirects.

John chose on October 28, 2026 to retain the migration backup for several years
and manage its Glacier Deep Archive lifecycle in this repository. The existing
standalone AWS stack `blogthedata-migration-backups` keeps its identity and
protections. [Backup infrastructure](migration-backups.md) owns its template,
review and human apply procedure. Source ownership does not establish deployment;
verify the live lifecycle and eventual storage-class transition separately.
Object Lock retention ended November 1, 2026. No teardown is authorized.

John retired Heroku and deleted the Heroku account by November 11, 2026. The old
app (release v315), its database and anything stored there are gone, so Heroku is
no longer a recovery path; the migration backup above is.

Blog images are now [rehosted on this site](blog-images.md), with responsive
WebPs; the original-source receipts are in Git history. The `blogthedata` S3
bucket and CloudFront distribution remain retained; rehosting does not authorize their retirement.
Preserve private exports, independent backups, the recipe archive and migration
receipts. Git history retains the completed plan bundle. The source repository
can be unarchived for an authorized recovery.
