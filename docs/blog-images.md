# Blog images

Migrated article images live in `public/blog/media/migrated/`. The runtime map
in `src/lib/blog/image-variants.json` supplies their intrinsic dimensions and
responsive WebP candidates (widths 480, 960 and 1440) for hero images, article
bodies and cards. New PagesCMS uploads use their authored root-relative paths
under `public/blog/media/`.

Original AWS objects and infrastructure remain retained; rehosting does not
authorize retiring their bucket, distribution or backup resources.

`build/check-blog-media.mjs` decodes and validates every `.webp` file under
`public/blog/media/` on each build. `tests/unit/blog-html-and-media.test.ts` verifies that
every authored post image and responsive variant points to an existing local
file, and `tests/built-csp.test.mjs` verifies emitted images under the
same-origin CSP.
