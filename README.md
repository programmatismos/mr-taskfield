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
key. Refunding an order or revoking a key blocks that key and deactivates it.
The Licences tab issues and revokes keys directly. The Accounts tab lists
accounts and their active licences. Without the env vars, the admin routes do
not exist and the URL shows the normal app. Put the server behind HTTPS before
you use the portal on the internet.

## License

Mr. TaskField uses the [MIT License](LICENSE). You can use, change and sell it,
including for commercial use. Keep the copyright notice.
