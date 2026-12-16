# Mr. TaskField

Mr. TaskField is a task app. It keeps your tasks in fields, links tasks that
depend on each other, and shows them on a timeline. It has reminders, notes,
a backup export, and a graph view of how tasks connect.

The data stays on your computer in a local SQLite database. It runs as a local
web app or as a Windows desktop app.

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
To turn it on, set two environment variables:

```bash
export LICENSE_SECRET="the secret the app checks licence keys with"
export ADMIN_PATH="/your-secret-path"          # 8+ characters: letters, numbers, - and _
export ADMIN_PASSWORD="at least 12 characters"
npm start
```

Open `http://127.0.0.1:4178/your-secret-path/` and sign in with the password.
The Orders tab records orders by hand; marking an order paid issues its licence
key. With Polar connected (see below), a pending order can also get a hosted
payment link, and payment issues the key by itself. Refunding an order or
revoking a key blocks that key and deactivates it. The Licences tab issues and
revokes keys directly. The Accounts tab lists accounts and their active
licences. Without the env vars, the admin routes do not exist and the URL shows
the normal app. Put the server behind HTTPS before you use the portal on the
internet.

## Payments with Polar

The admin portal can take payments through [Polar](https://polar.sh). Polar is a
merchant of record: it collects the money, makes invoices and handles sales tax.
When a customer pays, Polar calls a webhook on your server. The server checks
the signature, marks the order paid and issues the licence key in the Licences
tab. A full refund in Polar marks the order refunded and revokes the key. A
partial refund leaves the key active. Orders made by other Polar checkouts that
do not come from the portal are also recorded and get a key with one seat.

To set it up:

1. Create a Polar organization and one product. The checkout sets the price
   per order from the order amount, so the product price does not matter.
   Use the sandbox dashboard while you test.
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
npm start
```

In the admin portal, add an order and click **Polar payment link**. Copy the
link and send it to the customer. The link expires after 24 hours; click **New
payment link** to make another. When the order says `paid` with a `via Polar`
note, copy the key from the Licences tab and send it to the customer. Refund
Polar orders in the Polar dashboard. The portal does not refund them, so the
money and the key stay in step. The webhook URL must be public over HTTPS; a
server that only listens on `127.0.0.1` needs a tunnel or a public host.

## License

Mr. TaskField uses the [MIT License](LICENSE). You can use, change and sell it,
including for commercial use. Keep the copyright notice.
