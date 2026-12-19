# Mr. TaskField

Mr. TaskField is a task app. It keeps your tasks in fields, links tasks that
depend on each other, and shows them on a timeline. It has reminders, notes,
a backup export, and a graph view of how tasks connect.

The data stays on your computer in a local SQLite database. It runs as a local
web app or as a Windows desktop app. Signed-in accounts also sync between
devices. Settings -> Sync shows in plain words when this device has not synced,
which changes are still waiting to send, and which device won a conflict. Read
[RECOVERY.md](RECOVERY.md) for offline work, conflict recovery, backup restore
and lost-device steps.

## Run the web app

You need Node.js 22.5 or newer.

```bash
npm install
npm start
```

Then open <http://127.0.0.1:4178> in your browser.

For development with auto-restart:

```bash
npm run dev
```

To deploy on a small Linux server with HTTPS, systemd and SQLite backups, read
[DEPLOYING.md](DEPLOYING.md). When you host behind an HTTPS proxy, set
`PUBLIC_URL` to your public HTTPS address and set `RESEND_API_KEY` and
`MAIL_FROM` so sign-in links are sent by email. Set `SUPPORT_EMAIL` to the
private inbox shown on the Support, Privacy, Terms, Refund and Buy pages.
For public launch, also set `SELLER_NAME` and `SELLER_ADDRESS` (the seller
shown on those pages) and `REFUND_DAYS` (the refund window in days, default 14).
If the seller details are not set, the pages say so and the startup log warns.

## Share a field

Open a field and click **Edit field** to share it in two ways:

- **Public view link** creates a read-only page at `/share/<token>`. Anyone
  with the link can see the field and its tasks, steps and due dates. Notes are
  not shown. Turn it off to close the link; the next link is a new token.
- **Shared with accounts (view only)** adds an email address. That account sees
  the field and its tasks in the app with a **View only** mark and can read
  tasks and steps. Notes stay private to the owner. It cannot edit, complete or
  delete anything in the field, and its writes are refused by the server. You can add an email before
  that person has signed in; they see the field after they sign in. A field
  holds up to 5 viewers, and an account can view up to 10 shared fields. The
  owner must be signed in.

Shared fields stay out of the viewer's All tasks, Timeline, Graph and
Reminders views. Deleting the field or replacing data clears its public link
and account viewers.

## Health check

`GET /health` is a public check for monitoring. It needs no sign-in and does
not show private data. It runs a small database query on each request.

- `200` with `{"ok":true,"status":"up","database":"ok","version":"..."}`:
the server is up and the database answers.
- `503` with `{"ok":false,"status":"down","database":"down","version":"..."}`:
the server is up but the database check failed. Look for
`[health] Database check failed` in the server log.
- Other methods, such as `POST`, return `405`.

The response has `Cache-Control: no-store`. Point your monitoring tool at
`https://<your-server-address>/health` and alert when the status is not `200`.
If you run the optional `PUBLIC_PORT` public edge for a tunnel, that edge also
answers `GET /health`, so the tunnel address works for the checker. It also
serves read-only share links (`/share/<token>`), the public field API
(`/api/public/fields/<token>`) and the static files that page needs, so share
links work through the tunnel. Other app pages and private API paths still get
a `404` on that edge.

## Operator alerts

Set `ALERT_WEBHOOK_URL` to a Slack incoming webhook, or to any URL that accepts
a JSON body with a `text` field. The server then sends one line as an alert when
a checkout fails, the checkout limit is hit, a Polar webhook fails, or a licence
email fails (including expiry reminders). Each line starts with `[buy]`,
`[payments]` or `[email]`. At most 20 alerts go out in one minute. Without the
variable, these lines go to the server log only. The offsite backup job in
[DEPLOYING.md](DEPLOYING.md) also uses `ALERT_WEBHOOK_URL` and sends a `[backup]`
alert when a copy fails.

## Run the desktop app

You need Rust and the Tauri prerequisites for your system. See
<https://tauri.app/start/prerequisites/>.

```bash
npm install
npm run desktop:dev
```

To build a Windows installer, run `npm run desktop:release`. Read
[RELEASING.md](RELEASING.md) for the full release steps.

## Admin portal (licences and orders)

The server has a private admin portal for licences and orders. It is off by
default, has no link in the app, and is not copied into the desktop installer.
To turn it on, set the environment variables and start on port 4178. On Windows with Git Bash, add
`MSYS_NO_PATHCONV=1` so `ADMIN_PATH` does not become a Windows path:

```bash
MSYS_NO_PATHCONV=1 PORT=4178 \
  LICENSE_SECRET="the secret the app checks licence keys with" \
  ADMIN_PATH="/your-secret-path" \
  ADMIN_PASSWORD="at least 12 characters" \
  npm start
```

`ADMIN_PATH` must be 8+ characters: letters, numbers, `-` and `_`.
`ADMIN_PASSWORD` must be at least 12 characters.

Before you start, stop any old server on port 4178. In Git Bash, find its
process ID, then stop it:

```bash
netstat -ano | grep ':4178.*LISTENING'
taskkill //PID <pid> //F
```

Check the log for `[admin] Admin portal is on`. Then open
`http://127.0.0.1:4178/your-secret-path/` and sign in with the password.
The Orders tab records orders by hand; marking an order paid issues its licence
key. Pending and paid orders have an **Edit** button to fix a typo in the
customer email or change the name or notes. On a pending order you can also
change the seats, amount, currency and expiry. On a paid order you can change
the seats or expiry: the old key is revoked and a new key is issued, and the
email state clears so you can send the new key to the customer. Devices that
were signed in stay signed in until the new key is activated; the new seat
count and expiry take effect at activation. If the new key has fewer seats, the
replacement-key banner and Licence tab tell the customer how many signed-in
devices activating it will sign out. Until the replacement key is activated,
the Orders tab marks the order as **Replacement pending** and shows that the old
key still holds seats. Its **End hold** button drops the account to Free and
signs out extra devices without a refund; the replacement key stays valid and
the order stays paid. Changing the
email also lets you send the key to a new address. The amount and currency stay
fixed after payment; refund the order and make a new one to change them. With
Polar connected (see below), a pending order can also get a hosted payment
link, and payment issues the key by itself. Refunding an order or
revoking a key blocks that key and deactivates it. The Licences tab issues and
revokes keys directly. The Accounts tab lists accounts and their active
licences. Each tab has a search box and a status filter; the line beside them
shows how many rows match. The Action log tab records each paid-order edit,
reissue, refund, key revoke, End hold and account deactivation with the time,
order, licence and reason. It keeps the latest 200 actions and removes entries
older than 180 days; set `ADMIN_ACTION_LOG_LIMIT` or
`ADMIN_ACTION_RETENTION_DAYS` to change these. Without the env vars, the admin routes do not exist and the URL shows
the normal app. Put the server behind HTTPS before you use the portal on the
internet.

### Back up the admin data

The app's export file (Settings -> Export, `GET /api/export`) holds only one
account's fields, tasks, steps, notes and links. It does not hold orders,
licences, payment events or any other admin table. Keep it that way: customers
can download their own export, so admin data must never be in it.

To back up orders, licences and payment events, copy the SQLite file. Stop the
server first, then copy `app.db` from the data folder. The folder is `DATA_DIR`
if set, or `data/` next to the server by default. Settings shows the full file
path as `dataFile`. If `app.db-wal` and `app.db-shm` sit beside the file, copy
them too, or run `sqlite3 app.db ".backup backup.db"` if the server must stay
up.

To restore, stop the server, put the copied file back as `app.db`, remove any
old `app.db-wal` and `app.db-shm`, then start the server.

## Payments with Polar

The admin portal can take payments through [Polar](https://polar.sh). Polar is a
merchant of record: it collects the money, makes invoices and handles sales tax.
When a customer pays, Polar calls a webhook on your server. The server checks
the signature, marks the order paid and issues the licence key in the Licences
tab. A full refund in Polar marks the order refunded and revokes the key. A
partial refund leaves the key active. Paid orders for the same product from other
Polar checkouts that do not come from the portal are also recorded and get a key
with one seat. Paid orders for other products are ignored. A cancelled order paid
through an old link becomes paid again, so refund it in Polar to undo it.

To set it up:

1. Create a Polar organization and one product. The checkout sets the price
   per order from the order amount, so the product price does not matter.
   Use the sandbox dashboard while you test.
   The public Buy page at `/buy` sells a fixed Pro offer with these env vars:
   `BUY_PRICE` (default `20`), `BUY_CURRENCY` (default `USD`), `BUY_SEATS`
   (default `2`) and `BUY_TERM_DAYS` (default `365`). It starts a new pending
   order and a Polar checkout. After payment, the webhook issues the key and
   Resend emails it to the customer. The page is on only when Polar checkout,
   the Polar webhook and Resend email are all set. Each address can start at
   most 20 checkouts in 10 minutes. A blocked checkout and a failed checkout
   or licence email each write a line to the server log with `[buy]`,
   `[payments]` or `[email]`. Set `CHECKOUT_URL` to
   `https://<your-server-address>/buy` so the Licence tab has a Buy link.
2. In Polar, create an organization access token and copy the product ID.
3. In Polar Settings -> Webhooks, add an endpoint with URL
   `https://<your-server-address>/api/payments/polar/webhook`. Select the
   `order.paid` and `order.refunded` events. Copy the signing secret.
4. Set the env vars and start the server:

```bash
export POLAR_ACCESS_TOKEN="polar_oat_..."
export POLAR_PRODUCT_ID="your-product-id"
export POLAR_WEBHOOK_SECRET="whsec_..."
# export POLAR_SERVER="sandbox"            # use the Polar sandbox
export POLAR_SUCCESS_URL="https://..."     # optional page after payment
# export PUBLIC_PORT="4179"                # optional public edge for a tunnel
# export TRUST_PROXY="1"                   # set when an HTTPS proxy sits in front
# optional: email the licence key with Resend
export RESEND_API_KEY="re_..."
export MAIL_FROM="Mr. TaskField <licences@your-domain>"
# optional: private support inbox shown on legal and support pages
export SUPPORT_EMAIL="support@your-domain"
npm start
```

With `RESEND_API_KEY` and `MAIL_FROM` set, payment sends the licence key to the
customer once in a plain-text email through [Resend](https://resend.com).
Without these vars, no email is sent and you copy the key as below. A paid
order has an **Email key** or **Resend key** button, so you can send the key
again by hand. If an email fails, the order shows `Email failed` and you can
use the button to try again. A signed-in customer can click **Send my licence key**
on the Licence tab to email their own active or unused key to the account address.
The server also checks for active licences that expire within 7 days and emails
one reminder for each licence before it expires. Set `EXPIRY_REMINDER_DAYS` to
change that window, or `EXPIRY_REMINDER_POLL_MS` to change the check interval.
The Orders tab **Needs attention** card lists licences expiring soon, and the
Licences tab marks them **Expires soon**.
Resend needs a verified domain for the `MAIL_FROM`
address, unless you test with `onboarding@resend.dev` (see below).

In the admin portal, add an order and click **Polar payment link**. Copy the
link and send it to the customer. The link expires after 24 hours; click **New
payment link** to make another. When the order says `paid` with a `via Polar`
note, copy the key from the Licences tab and send it to the customer. The
Orders tab shows a **Needs attention** card: pending orders whose payment link
was made more than 10 minutes ago and was not paid yet, and paid orders whose
key email failed. A newer link stays out of the card for 10 minutes, so a new
order does not look like a problem. The row shows when the link was made. Click
**Check Polar now** on a pending order to ask Polar for its order, in case a
webhook was missed. A paid order found there gets its key at once. Refund
Polar orders in the Polar dashboard. The portal does not refund them, so the
money and the key stay in step. The webhook URL must be public over HTTPS; a
server that only listens on `127.0.0.1` needs a tunnel or a public host.

Do not point a tunnel at the app port: that puts the whole app on the internet.
Set `PUBLIC_PORT` (for example `4179`) and point the tunnel at that port. The
public edge answers only for the admin path and
`/api/payments/polar/webhook`, and returns 404 for every other path. Set
`TRUST_PROXY=1` when an HTTPS tunnel sits in front. The sign-in limit then uses
the real caller address, and the admin cookie gets the `Secure` flag. Without
`TRUST_PROXY`, forwarded headers are ignored.

### Test in the sandbox

Use the Polar sandbox at <https://sandbox.polar.sh/start>. It has its own
account, organization, token and product. No real money moves.

1. Create a product and an organization access token in the sandbox dashboard.
   Copy the product ID.
2. Set the env vars and start the server:

```bash
export LICENSE_SECRET="test-license-secret"
export ADMIN_PATH="/mtf-admin-test-9f3k"
export ADMIN_PASSWORD="test-admin-password-123"
export POLAR_SERVER="sandbox"
export POLAR_ACCESS_TOKEN="polar_oat_..."
export POLAR_PRODUCT_ID="prod_..."
export POLAR_WEBHOOK_SECRET="whsec_..."   # from step 3
export PUBLIC_PORT="4179"
export TRUST_PROXY="1"
MSYS2_ENV_CONV_EXCL='*' npm start
```

`POLAR_SERVER=sandbox` sends API calls to the sandbox, not to production.
Without `ADMIN_PATH` and `ADMIN_PASSWORD` the webhook route does not exist.
`MSYS2_ENV_CONV_EXCL='*'` stops Git Bash on Windows from changing the
`ADMIN_PATH` value. The log must show `[admin] Admin portal is on`,
`[admin] Public edge on http://127.0.0.1:4179 (admin path and Polar webhook
only)` and `[payments] Polar is on (sandbox)`.

3. Pick a webhook relay. Polar needs a public HTTPS URL for
   `/api/payments/polar/webhook`:
   - Tunnel: run `cloudflared tunnel --url http://127.0.0.1:4179` and copy the
     HTTPS address it prints. Point the tunnel at `PUBLIC_PORT`, not the app
     port, so only the admin portal and the webhook are reachable. Open the
     portal through the tunnel address (`https://<address>/mtf-admin-test-9f3k/`)
     to check the `Secure` cookie, or use `http://127.0.0.1:4178/...` locally.
     In the sandbox dashboard, add a webhook endpoint
     at `https://<address>/api/payments/polar/webhook`, format Raw, events
     `order.paid` and `order.refunded`. Copy its signing secret into
     `POLAR_WEBHOOK_SECRET` and restart the server. A new quick tunnel gets a
     new address, so update the endpoint URL.
   - Polar CLI, no tunnel: run `polar auth login --sandbox`, then
     `polar webhook listen http://localhost:4178/api/payments/polar/webhook`.
     Copy the `Secret` it prints into `POLAR_WEBHOOK_SECRET`, restart the
     server and keep the terminal open.
4. Open `http://127.0.0.1:4178/mtf-admin-test-9f3k/`, sign in, and add a
   pending order with an amount above zero. Click **Polar payment link** and
   copy the link.
5. Open the link and pay with card `4242 4242 4242 4242`, any future date and
   any CVC. The order must show `paid` with a `via Polar` note and a licence
   key. The key must be active in the Licences tab.
6. In the sandbox dashboard, refund the paid order. The order must show
   `refunded` and the key must be revoked.
7. To test a partial refund, pay for a new order, then refund part of it in the
   sandbox dashboard. The order must stay `paid`, the key must stay active, and
   the log must show `Partial refund on order ...; its licence stays active`.
8. To test a cancelled order that gets paid, click **Cancel** on a pending
   order that already has a payment link, then pay through that old link. The
   order must become `paid` with a key, and the log must say to refund in Polar
   to undo. Refund it in Polar to undo.

### Test licence emails

To test real licence emails in the sandbox, use a Resend API key from an
account with no verified domain. Set `MAIL_FROM="onboarding@resend.dev"` and
put the email address of your Resend account on the order. Such a key sends
only to that address; it rejects other addresses with a `403`. After payment,
the order must show `Key emailed`, and the email must hold the same key as the
Licences tab. If the email fails, the order shows `Email failed`.

To test a failed email, add an order with an email address that is not your
Resend account (with `onboarding@resend.dev`) and pay it. Resend rejects it
with `403`, the order shows `Email failed`, and the log shows `[email] Licence
email failed for order ...`. Hover `Email failed` to see the error. To test a
retry, click **Resend key** on a `Key emailed` order (with a verified domain,
or with the test sender and your account address). The email must arrive
again, the notice must say `Licence key emailed to the customer.`, and the
order must keep `Key emailed`.

If the Polar delivery log shows `403`, the secret does not match
`POLAR_WEBHOOK_SECRET`, or your computer clock is more than 5 minutes off.

## Run the browser tests

The browser tests use Playwright. `tests/browser-smoke.spec.mjs` covers sign-in,
sync notices, the first-run guide and account deletion.
`tests/sync-devices.spec.mjs` runs two separate browser sessions as two devices
and covers offline edits, conflict resolution, backup restore and lost-device
revocation. Run them with:

```bash
npm run test:browser
```

It needs Google Chrome or Microsoft Edge. It uses the browser it finds in the
normal install locations. If your browser is somewhere else, set
`BROWSER_PATH` to the full path of the browser program:

```bash
export BROWSER_PATH="/path/to/chrome"
npm run test:browser
```

The browser test is not part of `npm test`. Run `npm test` for the unit and
server tests. `tests/buy-sandbox.test.mjs` checks the public Buy page against a
local Polar sandbox API stub: checkout, signed paid webhook, emailed key and
activation. Before each release, run both checks in one command:

```bash
npm run release:check
```

## License

Mr. TaskField uses the [MIT License](LICENSE). You can use, change and sell it,
including for commercial use. Keep the copyright notice.
