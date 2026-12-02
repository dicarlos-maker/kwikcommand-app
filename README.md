# KwikCommande

KwikCommande is an invite-only multi-tenant ordering MVP for shops and restaurants. It includes a public shop directory, per-shop product catalogs and orders, customer order tracking, merchant accounts, and a platform-admin console.

## Run locally

Requirements: Node.js `>=22.13.0` and npm.

1. Install dependencies: `npm.cmd install`.
2. Create the first platform-admin account: `npm.cmd run setup-admin`. Save the generated password securely; the command prints it once and does not replace existing credentials.
3. Start the app: `npm.cmd start`.
4. Open `http://127.0.0.1:3000` and sign in with the generated administrator username/password.
5. In **Admin plateforme**, create a shop and provide its manager's email. Copy and privately send the single-use invitation link. The manager sets a password of at least 12 characters to activate their account.

By default, the server uses persistent local PGlite storage at `.data/postgres`. Set `PGLITE_DATA_DIR` to use another local directory. For hosted environments, set `DATABASE_URL` to a PostgreSQL connection string and `PUBLIC_BASE_URL` to the public HTTPS origin; both are required when `NODE_ENV=production`. Shop QR codes encode URLs from `PUBLIC_BASE_URL`. The server applies numbered SQL migrations at startup. Never commit `.env` or database credentials.

The local server binds to `127.0.0.1` by default. Set `HOST` only when intentionally exposing it on a trusted network; public deployment requires HTTPS and secure hosting.

## Deploy to Netlify

The Netlify configuration publishes only the static storefront and routes `/api/*` to a Netlify Function. The function requires a persistent hosted PostgreSQL database; the local PGlite database and `.data` folder are not deployed.

1. Create a hosted PostgreSQL database and keep its connection string. A pooled connection string is recommended for serverless functions.
2. In Netlify, import the public GitHub repository `dicarlos-maker/kwikcommand-app`. The committed `netlify.toml` configures the build and function directories.
3. In the Netlify site's environment-variable settings, add `DATABASE_URL`, `ADMIN_USERNAME`, `ADMIN_PASSWORD` (at least 24 characters), and `PUBLIC_BASE_URL` (the site's HTTPS origin, for example `https://your-site.netlify.app`). Keep secrets in Netlify, not in Git.
4. Deploy or trigger a redeploy. The function applies database migrations and seeds the platform-admin account on its first request.
5. Test the public storefront and sign in to the platform-admin page. Check function logs in Netlify if an API request fails.

The deployed site uses a separate database from local development. Existing local shop, product, and order data is not copied automatically.

## Included workflows

- **Platform admin:** can add shops without a fixed application-level shop limit, invite each owner, view shop counts/order totals, pause/reactivate shops, renew an unused/expired invitation, and download a QR code for each shop's public ordering page.
- **Merchant:** signs in with the invited email, manages products and availability, opens/closes the storefront, and advances order statuses. Product/order API access is scoped to the merchant's shop membership and enforced by the server.
- **Customers:** browse active shops, submit orders, and look up order progress using the order reference and phone number. Prices and order totals are calculated from the server catalog, not trusted from the browser.
- **Order notifications:** the order summary opens WhatsApp to `+229 01 97 27 57 86`.

Invitation links expire after 72 hours and are single-use. The app does not send invitation emails; the platform admin must deliver the link through a private channel. Capacity for a large number of shops depends on the PostgreSQL host and deployment resources.

The merchant order screen displays the latest 300 orders for its shop; dashboard totals are calculated separately across the full database history.

## Payment and launch limitations

MTN MoMo and Moov Money are **demo selections only**. They do not initiate a payment, collect money, or confirm a transaction. Live Mobile Money requires an approved provider, server-side payment verification, webhook handling, reconciliation, and payout configuration.

Shop QR codes open the shop's ordering page; they do not collect payment. This is a functional SaaS MVP, not yet a production launch package. Before selling access publicly, configure managed PostgreSQL, HTTPS, backups and restore drills, monitoring, email delivery, privacy/terms and data-retention policies, operational support, and provider-approved payments. Subscription billing, automatic plans, staff invitations beyond the shop owner, product image uploads, and production email delivery are not implemented.
