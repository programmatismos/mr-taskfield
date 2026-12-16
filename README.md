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

## License

Mr. TaskField uses the [MIT License](LICENSE). You can use, change and sell it,
including for commercial use. Keep the copyright notice.
