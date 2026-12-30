# SEO & AI visibility (sitemaps, robots.txt, llms.txt)

Dynamic, database-driven crawler files for **https://cubigent.com**, built and served by this backend and managed from
CRM-Admin → **SEO & AI Visibility**.

## What is served

| URL on cubigent.com | Content |
|---|---|
| `/sitemap.xml` | **Index** listing one child sitemap per category (full URLs) |
| `/sitemap-pages-<group>.xml` | Public pages by group: `company`, `products`, `industries`, `resources`, `legal` … (first URL segment) |
| `/sitemap-tools-<category>.xml` | Free tools per category (`finance`, `hr`, `sales`, `marketing` …) incl. the category hub page; `general` = the tools hub |
| `/sitemap-blog-<category>.xml` | Published blog posts per blog category (`general` = uncategorised), `lastmod` = post `updatedAt` |
| `/sitemap-glossary-<category>.xml` | Published glossary terms per glossary category (`general` = uncategorised) |
| `/sitemap.css` | Static stylesheet linked from the XML (served by the website, not the backend) |
| `/robots.txt` | Shared exclusions + per-crawler allow/block groups + `Sitemap:` line |
| `/llms.txt` | Curated map of the best pages (max 100 links). `/llms-full.txt` is optional (off by default) |

Rules the generator enforces: no priority/changefreq; `lastmod` only when a real date exists; empty categories produce no
file; a category over 10,000 URLs continues in `…-1.xml`, `…-2.xml`; `SEO_SITEMAP_LAYOUT=combined` switches back to one
single `sitemap.xml` holding every URL; excluded and noindex pages never
appear in the sitemap **or** llms.txt; only `https://cubigent.com` URLs; no duplicate URLs; robots can never contain
`Disallow: /` for `*`. If any check fails the new set is **not** published and the last good files keep being served.

`/sitemap` on the website stays the human-readable, clickable HTML page. The machine-readable sitemap is `/sitemap.xml`.
The old `crm.keywordsfly.com` names (`/page-sitemap.xml` …) and the flat child files (`/sitemap-pages.xml`, `-tools`,
`-blogs`, `-glossary`) now 301 to `/sitemap.xml`.

**Domain.** Every URL in the three files uses `SEO_PUBLIC_ORIGIN` from the backend `.env` (default
`https://cubigent.com`). Change it there and the files are rebuilt on the next run; URLs on any other host fail validation.

**Browser view.** The website serves an organised page (`sitemap-view.html`) to browsers that open any `sitemap*.xml` URL: the index as a table of full child URLs, each child as a table of full page URLs. Crawlers receive the XML. See the frontend `SEO_SETUP.md`.

**Styling.** The raw XML links `/sitemap.css` (`<?xml-stylesheet type="text/css" …?>`). XSLT styling is deliberately
not used: Chrome removed XSLT support from stable releases (Chrome 158, Nov 2026) and other browsers plan to follow, so
an XSLT sitemap would show as plain text. CSS styling still works and crawlers ignore it.

**Rollout.** `GENERATOR_VERSION` is stored on the snapshot; after deploying a newer generator the worker rebuilds the
files once (reason `generator-upgrade`) so the old index + children are replaced without a manual regenerate.

## Human-readable site directory (`/sitemap` page)

The website's `/sitemap` page is a searchable directory of **every** public page, free tool, blog post and glossary
term, grouped by category (tools by Finance / HR / Sales…, blogs and glossary by their CMS categories, glossary also
A–Z). It is fed by one public, read-only endpoint:

`GET /api/public/sitemap` → `{ origin, generatedAt, totals, pages[], tools, blogs, glossary }`
(each of `tools` / `blogs` / `glossary` is `{ hubPath, basePath, total, groups: [{ name, slug, hubPath, items: [[label, slug], …] }] }`).

* Built by `services/siteDirectory.ts` from the **same sources as the XML sitemaps**: the published SEO config (so admin
  "extra pages" / exclusions apply), published and not-in-the-future blog posts and glossary terms. They cannot disagree.
* Free-tool names and categories come from `config/toolCatalog.ts`. A unit test (`TC-SDIR-001`) fails if a slug is added
  to `SEO_TOOL_SLUGS` without a catalogue entry (or vice-versa) — add both when a new tool ships.
* Cached in-process for 5 minutes (`SITE_DIRECTORY_TTL_SECONDS`), plus `ETag` / `Cache-Control: public, max-age=300`;
  rate-limited (`SITE_DIRECTORY_RATE_LIMIT`, default 60/min per visitor). If the database is briefly unavailable the last
  good copy is served.
* Website side: `cubigent-public/src/pages/static/Sitemap.jsx` (data helpers in `src/utils/siteDirectory.js`). The
  hand-written page list is always shown; if the API fails the page keeps working and offers a retry. Every entry is a
  real `<a href>` so crawlers can follow it.
* Local development: `cubigent-public/vite.config.js` proxies `/sitemap*.xml`, `/robots.txt` and `/llms*.txt` to the
  backend (`VITE_DEV_BACKEND`, default `http://localhost:8000`).

## How files stay fresh

1. Saving, publishing, unpublishing, scheduling-publish, re-slugging or deleting a blog post / glossary term sets a
   "dirty" flag in MongoDB (model hooks, so the scheduler and scripts are covered too).
2. A background job (`jobs/seoVisibility.ts`, every 30 s) rebuilds when the flag is set. It also rebuilds once a day
   as a safety net, and at startup if the files are missing.
3. A rebuild writes a complete new *generation* of snapshots, validates it, then flips a pointer with a
   compare-and-set (safe with several server instances). The previous generation is kept as last-known-good.
4. Public routes read the snapshot (one indexed read) and answer with `ETag`, `Last-Modified`,
   `Cache-Control: public, max-age=300, stale-while-revalidate=3600` (304 when unchanged).

Result: a blog post published in the admin is in `sitemap-blogs.xml` within ~30 s on the origin, and visible to
crawlers once CloudFront's 5-minute cache expires.

## Admin workflow

Permission module **seoVisibility** (super admin always has it; staff get it in *Staff & Access*):

* `read` – view settings, previews, history, audit trail
* `update` – edit the draft, "Update files now"
* `publish` – approve & publish, restore an earlier version. A staff member **cannot approve their own draft**;
  a super admin may publish directly.

Draft → preview (exact file text, with validation errors) → publish (diff shown, optional note) → history.
Every save/publish/restore/regeneration is written to an append-only audit trail with before/after.

API (all under `/api/seo-visibility`, admin token required): `GET /`, `PUT /draft`, `DELETE /draft`,
`GET /preview?file=`, `POST /publish`, `POST /regenerate`, `GET /revisions`, `GET /revisions/:v`,
`POST /revisions/:v/rollback`, `GET /audit`.

## One-time setup (DevOps)

1. **Environment** (backend): `SEO_PUBLIC_ORIGIN=https://cubigent.com` (the domain used in every URL), optional `SEO_SITEMAP_LAYOUT=categories|combined`, `SEO_VISIBILITY_INTERVAL_SECONDS=30`,
   `SEO_VISIBILITY_JOB_DISABLED=true` on instances that should not run the worker.
2. **CloudFront** (distribution for cubigent.com): add an origin `api.cubigent.com` (HTTPS only) and these path-pattern
   behaviors, **above** the default S3 behavior:
   `/sitemap.xml`, `/sitemap-*.xml` (legacy redirects), `/robots.txt`, `/llms.txt`, `/llms-full.txt` (`/sitemap.css` stays on S3)
   → origin `api.cubigent.com`, methods GET/HEAD, cache policy that honours the origin `Cache-Control`
   (e.g. managed *CachingOptimized*; the origin sends max-age 300), origin request policy *AllViewerExceptHostHeader*,
   no cookies/query strings forwarded.
3. **Remove the static copies** of `sitemap.xml`, `robots.txt`, `llms.txt` from the S3 bucket and public repo
   `public/` folder (they would be shadowed anyway, but stale copies cause confusion), and **disable the hourly
   `seo-refresh.yml` workflow** from the public repo – the backend replaces it.
4. **CloudFront custom error responses** (403/404 → `/index.html`) apply to the whole distribution. If you have them,
   a missing file would return HTML instead of a 404. The backend always has these files, so it only matters if the
   backend is down; CloudFront then serves the last cached copy (`stale-while-revalidate`).
5. Verify: `curl -I https://cubigent.com/robots.txt` → `200`, `content-type: text/plain`, `etag`, `cache-control: public, max-age=300…`;
   then submit `https://cubigent.com/sitemap.xml` in Google Search Console and Bing Webmaster Tools.

## Maintaining the built-in page and tool lists

Marketing pages and free-tool slugs live in `src/config/seoInventory.ts` (they come from the website code, not the
database). When a new public page or tool ships, either add it there or add the path under *Sitemap → Extra pages* in
the admin screen (no deploy needed). Blog and glossary URLs are always read from the database.

## Tests

`tests/unit/services/seoVisibilityBuild.test.ts` (generators, validation) and
`tests/integration/seoVisibility.test.ts` (endpoints, regeneration on content changes, last-known-good,
RBAC, draft/approve/publish/rollback, audit). Test IDs: `TC-SEOV-…`.
