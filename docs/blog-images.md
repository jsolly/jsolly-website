# Blog images

Migrated article images live in `public/blog/media/migrated/`. The runtime map
in `src/lib/blog/image-variants.json` supplies their intrinsic dimensions and
responsive WebP candidates (widths 480, 960 and 1440) for hero images, article
bodies and cards. It lists only the paths content names; an image without an
entry loads at its authored path alone. New PagesCMS uploads use their authored
root-relative paths under `public/blog/media/`.

Original AWS objects and infrastructure remain retained; rehosting does not
authorize retiring their bucket, distribution or backup resources.

`build/check-blog-media.ts` decodes and validates every `.webp` file under
`public/blog/media/` on each build, and `tests/security/content-security-policy.test.ts` loads
sampled posts in Chromium under the same-origin image CSP.
