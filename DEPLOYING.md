# Deploy on a small Linux server

This guide shows one simple setup for a small server:

- Debian or Ubuntu Linux.
- Node.js 22.5 or newer.
- systemd as the service manager.
- Caddy as the HTTPS web server in front of the app.
- SQLite backups with a systemd timer.

The examples use `tasks.example.com` as the public domain. Replace it with your
real domain.

## 1. Prepare the server

Point your domain at the server's IP address. Add an `A` record for an IPv4
address and an `AAAA` record for an IPv6 address.

Log in to the server as a user with `sudo` rights. Install the tools you need:

```bash
sudo apt update
sudo apt install -y curl ca-certificates gnupg sqlite3 ufw rsync \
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

# Support inbox shown on the Support, Privacy, Terms and Refund pages
SUPPORT_EMAIL=support@example.com

# Optional
ADMIN_ACTION_LOG_LIMIT=200
ADMIN_ACTION_RETENTION_DAYS=180
EXPIRY_REMINDER_DAYS=7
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
Set `SUPPORT_EMAIL` to a private inbox you check. The Support, Privacy, Terms
and Refund pages show it as a `mailto:` link. If it is empty or invalid, those
pages say the support email is not set on this server.
Set `TRUST_PROXY=1` because Caddy is one proxy hop in front of the app. Leave
`AUTH_DEV` unset. Leave `POLAR_SERVER` unset to use live Polar payments.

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

Copy the backup folder to another machine or object storage every day. A backup
on the same disk is lost if the server or disk fails. Encrypt offsite backups
because they hold customer emails, orders and licences.

For example, with `rclone`:

```bash
rclone copy /var/backups/mr-taskfield remote:mr-taskfield-backups
```

Use your own backup tool if you already have one.

### Restore a backup

Test this on a spare server or test folder before you need it.

Stop the app, remove the old write-ahead files, put the backup in place and start
the app again:

```bash
sudo systemctl stop mr-taskfield
sudo rm -f /var/lib/mr-taskfield/app.db-wal /var/lib/mr-taskfield/app.db-shm
sudo -u mr-taskfield cp /var/backups/mr-taskfield/app-YYYYMMDDTHHMMSSZ.db \
  /var/lib/mr-taskfield/app.db
sudo -u mr-taskfield chmod 600 /var/lib/mr-taskfield/app.db
sudo systemctl start mr-taskfield
```

Check the service log and open the admin portal. Confirm that orders, licences
and actions are present.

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

## Before public customer launch

- Keep `PUBLIC_URL` set to the public HTTPS address. Sign-in is off without it.
- Verify your sending domain in Resend and set `RESEND_API_KEY` and `MAIL_FROM`.
  In production, sign-in links and licence emails are sent through Resend.
- Create the production Polar product, token and webhook endpoint.
- Check the startup log for `[buy] Public Buy page is on`. Open `/buy`, pay in
  Polar sandbox first, and check that the key arrives by email.
- Send a real test email and open its sign-in link. Check that the session cookie
  has the `Secure` flag.
- Test one full backup restore and keep the backup copy offsite.
