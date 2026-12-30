# Which domain does what (and the settings that must match)

| Domain | What it is | Repo | Hosting |
|---|---|---|---|
| `https://cubigent.com` | Public website: marketing pages, blog, glossary, sitemap, robots.txt, llms.txt | cubigent-public | S3 + CloudFront |
| `https://cubigent.com/resources/free-tools/` | Free tools (same domain, sub-path) | Free-tools-cubigent | Hostinger, routed by CloudFront |
| `https://api.cubigent.com` | Backend API (also generates sitemap / robots / llms files) | CRM-backend | your server |
| `https://apps.cubigent.com` | Signed-in CRM app + customer links (forms, quotes, invoices, booking, careers) | crm-front | S3 (`cubigent-app-prod`) |
| `https://admin.cubigent.com` | Platform admin console | crm-admin | — |

Note: the dashboard host in all existing code, workflows and DNS-reachable checks is **apps**.cubigent.com (with an "s").

## CloudFront for cubigent.com
* default → S3 (public site)
* `/resources/free-tools/*` → Hostinger
* `/sitemap.xml`, `/sitemap-*.xml`, `/robots.txt`, `/llms.txt`, `/llms-full.txt` → `api.cubigent.com`  (see SEO_VISIBILITY.md)

## Backend environment (production)

| Variable | Value | Used for |
|---|---|---|
| `SITE_URL` | `https://cubigent.com` | public-website address: blog SEO pages, internal-link checks, SEO audit |
| `SEO_PUBLIC_ORIGIN` | `https://cubigent.com` (default) | host written inside sitemap / llms files |
| `CLIENT_URL` | `https://apps.cubigent.com` | CRM app address: emails, redirects, employee links |
| `PUBLIC_APP_URL` | `https://apps.cubigent.com` | customer-facing links (booking pages, popup share links) |
| `CORS_ORIGINS` | `https://cubigent.com,https://www.cubigent.com,https://apps.cubigent.com,https://admin.cubigent.com` | browsers allowed to call the API (built-in default now matches this plus the old keywordsfly hosts) |

## Front-end build settings

| App | Variable | Value |
|---|---|---|
| cubigent-public | `VITE_API_BASE_URL` | `https://api.cubigent.com/api` |
| cubigent-public | `VITE_DASHBOARD_URL` | `https://apps.cubigent.com` |
| crm-front (apps.) | `VITE_API_BASE_URL` | `https://api.cubigent.com/api` |
| crm-front (apps.) | `VITE_PUBLIC_APP_URL` | `https://apps.cubigent.com` (links shared with customers) |
| crm-front (apps.) | `VITE_SITE_URL` | `https://cubigent.com` (blog/glossary/pricing point to the public site as original) |
| crm-admin | `VITE_API_BASE_URL` | `https://api.cubigent.com/api` |
| crm-admin | `VITE_PUBLIC_APP_URL` | `https://cubigent.com` (here it means the *public website*: Public Pages list, SEO audit links) |
