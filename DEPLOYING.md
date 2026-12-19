# Deploying Mr. TaskField

Pick the path that fits your host:

- **Small Linux server:** the steps below (sections 1 to 7) use Debian or Ubuntu,
  Node.js 22.5 or newer, systemd, Caddy for HTTPS and a SQLite backup timer.
- **Any Node.js host with a persistent disk:** see
  [Deploy on a Node.js host](#deploy-on-a-nodejs-host) near the end, with short
  notes for specific providers.

The Linux server examples use `tasks.example.com` as the public domain. Replace
it with your real domain.

## 1. Prepare the server

Point your domain at the server's IP address. Add an `A` record for an IPv4
address and an `AAAA` record for an IPv6 address.

Log in to the server as a user with `sudo` rights. Install the tools you need:

```bash
sudo apt update
sudo apt install -y curl ca-certificates gnupg sqlite3 ufw rsync rclone \
  debian-keyring debian-archive-keyring apt-transport-https
```

Install Node.js 22 from NodeSource:

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node --version
```

The version must be 22.5 or newer.

Install Caddy from the official Caddy package repository:

```bash
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
  | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
  | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update
sudo apt install -y caddy
```

Open only the ports you need. Keep the app port closed to the internet:

```bash
sudo ufw allow OpenSSH
sudo ufw allow 80,443/tcp
sudo ufw enable
sudo ufw status
```

Create a dedicated user and the folders for the app, data and backups:

```bash
sudo adduser --system --group --no-create-home \
  --home /opt/mr-taskfield --shell /usr/sbin/nologin mr-taskfield
sudo mkdir -p /opt/mr-taskfield /var/lib/mr-taskfield \
  /var/backups/mr-taskfield /etc/mr-taskfield
sudo chown root:mr-taskfield /opt/mr-taskfield
sudo chmod 750 /opt/mr-taskfield
sudo chown mr-taskfield:mr-taskfield /var/lib/mr-taskfield /var/backups/mr-taskfield
sudo chmod 700 /var/lib/mr-taskfield /var/backups/mr-taskfield /etc/mr-taskfield
```

## 2. Install the app

Copy the project into `/opt/mr-taskfield` from your source checkout. Do not copy
the local `data` folder:

```bash
sudo rsync -a --delete --exclude node_modules --exclude data --exclude .git \
  ./ /opt/mr-taskfield/
```

Install the runtime packages:

```bash
cd /opt/mr-taskfield
sudo npm ci --omit=dev
sudo chown -R root:mr-taskfield /opt/mr-taskfield
```

Create the environment file:

```bash
sudo nano /etc/mr-taskfield/env
```

Put these values in it:

```bash
PORT=4178
DATA_DIR=/var/lib/mr-taskfield
PUBLIC_URL=https://tasks.example.com
TRUST_PROXY=1

LICENSE_SECRET=replace-with-a-long-random-secret
KEY_ENCRYPTION_SECRET=replace-with-another-long-random-secret
ADMIN_PATH=/replace-with-a-long-random-admin-path
ADMIN_PASSWORD=replace-with-a-long-random-password

# Leave AUTH_DEV unset in production.
# AUTH_DEV=1

# Polar
POLAR_ACCESS_TOKEN=polar_oat_...
POLAR_PRODUCT_ID=prod_...
POLAR_WEBHOOK_SECRET=whsec_...
POLAR_SUCCESS_URL=https://tasks.example.com/

# Public Buy page at https://tasks.example.com/buy
BUY_PRICE=20
BUY_CURRENCY=USD
BUY_SEATS=2
BUY_TERM_DAYS=365
# Shows an Open checkout / Buy link in Settings -> Licence
CHECKOUT_URL=https://tasks.example.com/buy

# Resend
RESEND_API_KEY=re_...
MAIL_FROM=Mr. TaskField <licences@example.com>

# Public legal and support details shown on the Support, Privacy, Terms,
# Refund and Buy pages
SUPPORT_EMAIL=support@example.com
SELLER_NAME=Your business or your full name
SELLER_ADDRESS=Street, city, postal code, country
# Refund window in days (default 14)
REFUND_DAYS=14

# Optional
ADMIN_ACTION_LOG_LIMIT=200
ADMIN_ACTION_RETENTION_DAYS=180
EXPIRY_REMINDER_DAYS=7

# Optional alerts: Slack incoming webhook or any URL that takes JSON { "text": "..." }
# ALERT_WEBHOOK_URL=https://hooks.slack.com/services/...
```

Make long random values with:

```bash
openssl rand -hex 32
```

Keep `LICENSE_SECRET` and `KEY_ENCRYPTION_SECRET` safe. If you change
`LICENSE_SECRET` later, old licence keys stop working. If you change
`KEY_ENCRYPTION_SECRET`, saved AI provider keys cannot be read.

Set `PUBLIC_URL` to your public HTTPS address. Sign-in links use this address.
If `PUBLIC_URL` is missing or not HTTPS, hosted sign-in is off.
Set `SUPPORT_EMAIL` to a private inbox someone watches. The Support, Privacy,
Terms, Refund and Buy pages show it as a `mailto:` link. If it is empty or
invalid, those pages say the support email is not set on this server.
Set `SELLER_NAME` and `SELLER_ADDRESS` to the real seller name and business
address (or your own name and address if you sell as an individual). They
appear on the same pages. If either is missing, those pages say the seller
name and address are not set on this server.
Set `REFUND_DAYS` to the refund window you offer, in days. The default is 14.
It appears as a `{{REFUND_DAYS}}` day window in the refund rule, terms and Buy
page.
Set `TRUST_PROXY=1` because Caddy is one proxy hop in front of the app. Leave
`AUTH_DEV` unset. Leave `POLAR_SERVER` unset to use live Polar payments.
Set `ALERT_WEBHOOK_URL` to get an alert when a checkout, a Polar webhook or a
licence email fails. The server log still gets the same line.

Protect the environment file so other users cannot read the secrets:

```bash
sudo chown root:root /etc/mr-taskfield/env
sudo chmod 600 /etc/mr-taskfield/env
```

## 3. Run the app with systemd

Create `/etc/systemd/system/mr-taskfield.service`:

```bash
sudo nano /etc/systemd/system/mr-taskfield.service
```

Put this unit in it:

```ini
[Unit]
Description=Mr. TaskField
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=mr-taskfield
Group=mr-taskfield
WorkingDirectory=/opt/mr-taskfield
EnvironmentFile=/etc/mr-taskfield/env
ExecStart=/usr/bin/node server.js
Restart=on-failure
RestartSec=3
UMask=0077

NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
ReadWritePaths=/var/lib/mr-taskfield
```

Start the service and check its status:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now mr-taskfield
sudo systemctl status mr-taskfield --no-pager
sudo journalctl -u mr-taskfield -n 50 --no-pager
```

Check that the app answers on the local address:

```bash
curl -I http://127.0.0.1:4178/
```

Read the logs while the app runs:

```bash
sudo journalctl -u mr-taskfield -f
```

The app should not show warnings about missing `LICENSE_SECRET`,
`KEY_ENCRYPTION_SECRET`, the admin portal or email.

## 4. Put Caddy in front

Edit `/etc/caddy/Caddyfile`:

```bash
sudo nano /etc/caddy/Caddyfile
```

Use this site block:

```caddyfile
tasks.example.com {
    reverse_proxy 127.0.0.1:4178
}
```

Caddy gets and renews the HTTPS certificate by itself. It also sends
`X-Forwarded-For` and `X-Forwarded-Proto` to the app. The app trusts them
because `TRUST_PROXY=1` is set.

Check and reload Caddy:

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
sudo systemctl status caddy --no-pager
```

Open these addresses in a browser:

- App: `https://tasks.example.com/`
- Admin portal: `https://tasks.example.com/<ADMIN_PATH>/`
- Polar webhook: `https://tasks.example.com/api/payments/polar/webhook`

Use the real `ADMIN_PATH` you put in the environment file for the admin portal.

## 5. Back up SQLite

Use `sqlite3 .backup` while the app runs. Do not copy the live `app.db` file by
hand while the app is writing to it.

Create `/usr/local/sbin/backup-mr-taskfield`:

```bash
sudo nano /usr/local/sbin/backup-mr-taskfield
```

Put this script in it:

```sh
#!/bin/sh
set -eu

BACKUP_DIR=/var/backups/mr-taskfield
DB=/var/lib/mr-taskfield/app.db
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
OUT="$BACKUP_DIR/app-$STAMP.db"

mkdir -p "$BACKUP_DIR"
sqlite3 "$DB" ".timeout 5000" ".backup '$OUT'"
sqlite3 "$OUT" "PRAGMA integrity_check;" | grep -qx ok
chmod 600 "$OUT"

# Keep 30 days of local backups.
find "$BACKUP_DIR" -type f -name 'app-*.db' -mtime +30 -delete
```

Make it executable:

```bash
sudo chmod 755 /usr/local/sbin/backup-mr-taskfield
```

Create `/etc/systemd/system/mr-taskfield-backup.service`:

```ini
[Unit]
Description=Back up the Mr. TaskField database

[Service]
Type=oneshot
User=mr-taskfield
Group=mr-taskfield
ExecStart=/usr/local/sbin/backup-mr-taskfield
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/mr-taskfield /var/backups/mr-taskfield
```

Create `/etc/systemd/system/mr-taskfield-backup.timer`:

```ini
[Unit]
Description=Daily Mr. TaskField database backup

[Timer]
OnCalendar=*-*-* 02:30:00
RandomizedDelaySec=15m
Persistent=true

[Install]
WantedBy=timers.target
```

Enable the timer, run a backup now and check the result:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now mr-taskfield-backup.timer
sudo systemctl start mr-taskfield-backup.service
sudo systemctl list-timers mr-taskfield-backup.timer --no-pager
sudo journalctl -u mr-taskfield-backup.service -n 20 --no-pager
sudo ls -l /var/backups/mr-taskfield
```

### Copy backups offsite

A backup on the same disk is lost if the server or disk fails. Copy the files
to another machine or to object storage every day. The job uses `rclone`, which
works with S3, Backblaze B2, Google Drive, SSH and many other targets. Encrypt
offsite backups because they hold customer emails, orders and licences.

Configure an rclone remote in `/etc/mr-taskfield/rclone.conf`. Run
`rclone config` to add your storage provider. Then add a second remote of type
`crypt` that wraps your storage remote, so rclone encrypts every file before it
leaves the server. Set `OFFSITE_REMOTE` to that encrypted remote and a folder,
for example `crypt:mr-taskfield-backups`.

```bash
sudo install -m 640 -o root -g mr-taskfield /dev/null /etc/mr-taskfield/rclone.conf
sudo RCLONE_CONFIG=/etc/mr-taskfield/rclone.conf rclone config
```

Create `/etc/mr-taskfield/offsite-backup.env`:

```bash
BACKUP_DIR=/var/backups/mr-taskfield
OFFSITE_REMOTE=crypt:mr-taskfield-backups
OFFSITE_KEEP_DAYS=30
RCLONE_CONFIG=/etc/mr-taskfield/rclone.conf
# Same webhook as the app, so a failed copy alerts you too.
# ALERT_WEBHOOK_URL=https://hooks.slack.com/services/...
```

```bash
sudo chown root:root /etc/mr-taskfield/offsite-backup.env
sudo chmod 600 /etc/mr-taskfield/offsite-backup.env
```

The script `scripts/offsite-backup.mjs` copies `app-*.db` with `rclone copy`.
It never deletes a remote file just because it is missing locally, so a lost
backup folder cannot wipe the offsite copy. It prunes remote files older than
`OFFSITE_KEEP_DAYS` only after a good copy, then checks that the newest file is
on the remote with the same size. On failure it writes `[backup]` to the log
and posts to `ALERT_WEBHOOK_URL` when that is set. It exits with an error.

Create `/etc/systemd/system/mr-taskfield-offsite-backup.service`:

```ini
[Unit]
Description=Copy Mr. TaskField backups offsite
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
User=mr-taskfield
Group=mr-taskfield
EnvironmentFile=/etc/mr-taskfield/offsite-backup.env
Environment=RCLONE_CACHE_DIR=/tmp/rclone-cache
ExecStart=/usr/bin/node /opt/mr-taskfield/scripts/offsite-backup.mjs
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadOnlyPaths=/var/backups/mr-taskfield
```

Create `/etc/systemd/system/mr-taskfield-offsite-backup.timer`:

```ini
[Unit]
Description=Daily offsite copy of Mr. TaskField backups

[Timer]
OnCalendar=*-*-* 03:15:00
RandomizedDelaySec=30m
Persistent=true

[Install]
WantedBy=timers.target
```

Enable the timer, run a copy now and check the result:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now mr-taskfield-offsite-backup.timer
sudo systemctl start mr-taskfield-offsite-backup.service
sudo systemctl list-timers mr-taskfield-offsite-backup.timer --no-pager
sudo journalctl -u mr-taskfield-offsite-backup.service -n 20 --no-pager
sudo RCLONE_CONFIG=/etc/mr-taskfield/rclone.conf \
  rclone lsf crypt:mr-taskfield-backups --include 'app-*.db'
```

The service log must show `[backup] Offsite copy ok: app-...db`. Run the service
by hand once more after the next local backup, and confirm that the remote list
shows the new file. Use your own backup tool instead if you already have one;
keep the same rules: copy only, prune only after a good copy, check the result,
and alert on failure.

### Restore a backup and run the drill

Run the restore drill once before launch and after each change to backups or
deploys. It copies the backup to a temporary folder, opens the copy and checks
it, so it does not touch the live data or the running app:

```bash
BACKUP=$(ls -1t /var/backups/mr-taskfield/app-*.db | head -n 1)
node /opt/mr-taskfield/scripts/restore-drill.mjs "$BACKUP"
```

The pass check is this line:

```text
[restore-drill] PASS: backup opens and passes the integrity check
```

The drill also prints `integrity: ok` and row counts for fields, tasks, accounts,
orders and licences when those tables exist. If it prints `[restore-drill] FAIL`
and exits with code 1, do not rely on that file. Pick an older backup or check
the backup service log, then run the drill again.

For a real restore, run the drill on the file first. Then stop the app, move the
old database aside, remove the old write-ahead files, put the backup in place and
start the app again:

```bash
sudo systemctl stop mr-taskfield
sudo mv /var/lib/mr-taskfield/app.db /var/lib/mr-taskfield/app.db.before-restore
sudo rm -f /var/lib/mr-taskfield/app.db-wal /var/lib/mr-taskfield/app.db-shm
sudo -u mr-taskfield cp /var/backups/mr-taskfield/app-YYYYMMDDTHHMMSSZ.db \
  /var/lib/mr-taskfield/app.db
sudo -u mr-taskfield chmod 600 /var/lib/mr-taskfield/app.db
sudo systemctl start mr-taskfield
```

Pass check after the restore:

```bash
curl -i https://tasks.example.com/health
sudo journalctl -u mr-taskfield -n 30 --no-pager
```

`/health` must return `200` with `"status":"up"`, and the log must have no
errors. Open the admin portal and confirm that the orders, licences and actions
you expect are present, and open the app to check one account's work. Keep
`app.db.before-restore` until you are sure, then delete it. Do the same on a
spare server or test folder once before launch.

## 6. Update the app

Back up the database first. Then copy the new code, install runtime packages and
restart the service:

```bash
# In your source checkout, after pulling the new code:
sudo rsync -a --delete --exclude node_modules --exclude data --exclude .git \
  ./ /opt/mr-taskfield/
cd /opt/mr-taskfield
sudo npm ci --omit=dev
sudo chown -R root:mr-taskfield /opt/mr-taskfield
sudo systemctl restart mr-taskfield
sudo journalctl -u mr-taskfield -n 50 --no-pager
```

## 7. Monitor with /health

`GET /health` is a public check that needs no sign-in. It runs a small
database query on each request. Point your monitoring tool or uptime checker
at `https://tasks.example.com/health`.

- `200` and `"status":"up"`: the server is up and the database answers.
- `503` and `"status":"down"`: the server is up but the database check failed.
  Check `sudo journalctl -u mr-taskfield -n 50 --no-pager` for
  `[health] Database check failed`, then check free disk space and the database
  file in `/var/lib/mr-taskfield`.

The response has `Cache-Control: no-store`, so proxies do not cache it. Alert
when the status is not `200`. From the server you can test it with:

```bash
curl -i https://tasks.example.com/health
```

If you use `PUBLIC_PORT` for a tunnel, the public edge answers `/health` as
well as the admin path and the Polar webhook. It also serves read-only share
links (`/share/<token>`), the public field API (`/api/public/fields/<token>`)
and the static files that page needs (`/styles.css`, `/js/share.js`,
`/logo.svg`). Point the uptime checker at `https://<tunnel-address>/health`.
Other app pages and private API paths still return `404` on that edge. Test the
tunnel address from outside the server with the same `curl -i` command, and
open one share link through the tunnel address after a deploy.

## Deploy on a Node.js host

Use these steps on any host that runs a long-running Node.js process and keeps
a disk. Steps that differ per host are in [Provider notes](#provider-notes).

### What the host must give you

- Node.js 22.5 or newer and `npm`.
- A process that stays up and runs `node server.js`.
- A `PORT` to listen on, and a network interface the host's HTTPS proxy can
  reach. Set `HOST=0.0.0.0` unless the host gives another listen address.
- A persistent disk or volume. Set `DATA_DIR` to a folder on it. The app keeps
  its SQLite file at `DATA_DIR/app.db` and its log files beside it. Without a
  persistent disk, data is lost on restart or deploy.
- One HTTPS proxy in front of the app. Set `TRUST_PROXY=1`, so the app reads the
  real caller address and marks the session cookie `Secure`.
- A public HTTPS address for `PUBLIC_URL`. Sign-in links use this address.
- One app instance only. Do not scale to two processes on the same SQLite file.

If the host sleeps idle apps, the first request after a sleep is slow. Files on
disk stay.

### Steps on any host

1. Copy the project to the host. Leave out the local `data` folder,
   `node_modules` and `.git`.
2. Install the runtime packages:

   ```bash
   npm ci --omit=dev
   ```

3. Set the start command to `node server.js` (with the full path when the host
   needs it) and set the environment variables below.
4. Open `https://<your-address>/health`. It must answer `200` with
   `"status":"up"`.
5. Set the Polar webhook URL to
   `https://<your-address>/api/payments/polar/webhook`.
6. Back up `DATA_DIR/app.db` with `sqlite3 .backup` on a timer, and keep a copy
   off the host.

### Environment variables

```bash
# Listen and files
HOST=0.0.0.0
PORT=<port from the host>
DATA_DIR=<persistent folder>/data
PUBLIC_URL=https://<your-address>
TRUST_PROXY=1

LICENSE_SECRET=replace-with-a-long-random-secret
KEY_ENCRYPTION_SECRET=replace-with-another-long-random-secret
ADMIN_PATH=/replace-with-a-long-random-admin-path
ADMIN_PASSWORD=replace-with-a-long-random-password

# Leave AUTH_DEV, POLAR_SERVER and PUBLIC_PORT unset in production.

# Polar
POLAR_ACCESS_TOKEN=polar_oat_...
POLAR_PRODUCT_ID=prod_...
POLAR_WEBHOOK_SECRET=whsec_...
POLAR_SUCCESS_URL=https://<your-address>/

# Public Buy page at https://<your-address>/buy
BUY_PRICE=20
BUY_CURRENCY=USD
BUY_SEATS=2
BUY_TERM_DAYS=365
CHECKOUT_URL=https://<your-address>/buy

# Resend
RESEND_API_KEY=re_...
MAIL_FROM=Mr. TaskField <licences@example.com>

# Public legal and support details
SUPPORT_EMAIL=support@example.com
SELLER_NAME=Your business or your full name
SELLER_ADDRESS=Street, city, postal code, country
REFUND_DAYS=14

# Optional
ALERT_WEBHOOK_URL=https://hooks.slack.com/services/...
ADMIN_ACTION_LOG_LIMIT=200
ADMIN_ACTION_RETENTION_DAYS=180
EXPIRY_REMINDER_DAYS=7
EXPIRY_REMINDER_POLL_MS=3600000
```

`HOST`, `PORT`, `DATA_DIR`, `PUBLIC_URL` and `TRUST_PROXY` must match the host.
The two secrets, the admin values, Polar, Resend and the legal values follow the
same rules as the Linux server guide above. Make long random secrets with
`openssl rand -hex 32`, and keep them the same across deploys.

Resend needs a verified sending domain for `MAIL_FROM`. Use
`onboarding@resend.dev` only for tests. Sign-in links and licence emails to
customers need your own domain and a verified domain in Resend.

### Provider notes

Each note below lists only what differs from the steps above. Add new hosts in
the same short form.

#### Alwaysdata Free (free subdomain)

- **Plan:** free HTTPS address at `https://<account>.alwaysdata.net`, 1 GB
  persistent disk, 256 MB RAM, no card. A Node site stops after 30 minutes
  idle and starts again on the next request. No custom domain on the free plan.
- **Node version:** set it to 22 or newer under **Environment > Node.js**.
- **Files:** copy the project to `/home/<account>/mr-taskfield`, without
  `data`, `node_modules` or `.git`. Over SSH run
  `npm ci --omit=dev` in that folder.
- **Site:** under **Web > Sites**, add a site of type **Node.js**. Command:
  `node /home/<account>/mr-taskfield/server.js`.
- **Settings for this host:**

  ```bash
  HOST=0.0.0.0
  PORT=<port shown in the site configuration>
  DATA_DIR=/home/<account>/mr-taskfield/data
  PUBLIC_URL=https://<account>.alwaysdata.net
  TRUST_PROXY=1
  ```

- **Webhook:** `https://<account>.alwaysdata.net/api/payments/polar/webhook`.
- **Email:** a free subdomain cannot be a verified Resend domain, so customer
  email needs your own domain or another host.
- **Backup:** run `sqlite3 .backup` on `DATA_DIR/app.db` over SSH, and keep a
  copy off the host.

#### Railway Free

- **Plan:** $0 a month with no card, $5 of usage credit each month (it does not
  roll over), 1 project with up to 3 services, each up to 1 vCPU and 0.5 GB
  RAM, one 0.5 GB volume, and one `*.up.railway.app` domain per service.
  Services sleep after 5 to 10 minutes without outbound traffic and wake on the
  next request. Free has no custom domain on app services. When the $5 is used
  up, services stop until the next billing cycle; the volume keeps its data.
  New accounts start with a 30-day trial with higher limits.
- **Deploy:** push the project to a Git repo and deploy it as a new Railway
  service. Railway builds the app and runs `npm start`, which is
  `node server.js`. Do not copy files by hand.
- **Volume:** on the project canvas, create a volume (Command Palette or right
  click), connect it to the service, and set its mount path to `/data`. Set
  `DATA_DIR=/data` so the SQLite file and logs stay on the volume.
- **Domain:** in the service under **Settings > Networking > Public
  Networking**, click **Generate Domain** to get
  `https://<service>.up.railway.app`.
- **Settings for this host:**

  ```bash
  HOST=0.0.0.0
  DATA_DIR=/data
  PUBLIC_URL=https://<service>.up.railway.app
  TRUST_PROXY=1
  ```

  Railway sets `PORT` for you. Do not set `PORT` yourself.
- **Webhook:**
  `https://<service>.up.railway.app/api/payments/polar/webhook`.
- **Email:** `up.railway.app` is not your domain, so verify your own domain in
  Resend for customer email. The app address can stay on `up.railway.app`.
- **Backup:** use `railway volume browse /`, or the volume backups in the
  Railway dashboard, and keep a copy off Railway.

#### Northflank Sandbox

- **Plan:** free, always on with no sleeping. A valid payment method is
  required to start, to prevent abuse. You get 2 projects, 2 services, 2 jobs,
  1 database addon, and up to $20 a month of resources on Northflank Cloud.
  CPU, RAM, volume storage and egress all count toward that $20. Scaling is
  limited, and the plan is not meant for production.
- **Deploy:** push the project to a Git repo and create a combined service
  from it. Use the buildpack builder, since the repo has no Dockerfile. The
  Node buildpack runs `npm start`, which is `node server.js`. If the start
  command is not detected, set it to `node server.js` in the service runtime
  settings.
- **Port:** under **Configure > Networking**, add a public HTTP port (for
  example name `http`, internal port `8080`). Northflank does not set `PORT`
  for you, so add `PORT=8080` to the service variables. Keep the port number
  in `PORT` and in the public port the same.
- **Volume:** on the service's volumes page, click **Add volume**, pick a
  name, the **Single Read/Write** access mode and a small size, then add
  container mount path `/data`. Save. Adding the volume redeploys the service,
  and volume size cannot be reduced later. Set `DATA_DIR=/data`. Use one
  instance only: Single Read/Write allows one pod, which suits SQLite.
- **Domain:** the public port gets an HTTPS address shaped like
  `https://http--<service>--<random>.code.run` with an automatic TLS
  certificate. Copy the exact address from the service's **Networking** page.
  You can also add your own domain to the team and link it to the port.
- **Settings for this host:**

  ```bash
  HOST=0.0.0.0
  PORT=8080
  DATA_DIR=/data
  PUBLIC_URL=https://http--<service>--<random>.code.run
  TRUST_PROXY=1
  ```

- **Webhook:**
  `https://http--<service>--<random>.code.run/api/payments/polar/webhook`.
- **Backup:** copy `DATA_DIR/app.db` out of the service with the Northflank
  file transfer tools or an in-app backup, and keep a copy off Northflank.

## Before public customer launch

- Keep `PUBLIC_URL` set to the public HTTPS address. Sign-in is off without it.
- Verify your sending domain in Resend and set `RESEND_API_KEY` and `MAIL_FROM`.
  In production, sign-in links and licence emails are sent through Resend.
- Create the production Polar product, token and webhook endpoint.
- Check the startup log for `[buy] Public Buy page is on`. Open `/buy`, pay in
  Polar sandbox first, and check that the key arrives by email.
- Set `SUPPORT_EMAIL` to an inbox someone watches, and send a test message to
  it. Set `SELLER_NAME`, `SELLER_ADDRESS` and `REFUND_DAYS`, then open
  `/terms`, `/privacy`, `/refunds`, `/support` and `/buy`. Confirm the seller,
  address, support email and refund window show with no "not set" message.
  Check that the startup log has no `[support]` or `[legal]` warning.
- Send a real test email and open its sign-in link. Check that the session cookie
  has the `Secure` flag.
- Run the restore drill on the newest backup and confirm
  `[restore-drill] PASS: backup opens and passes the integrity check`. Do one
  full restore test on a spare server or test folder, and keep a backup copy
  offsite.
