# Sync recovery

Mr. TaskField keeps a copy of your work on each signed-in device. Sync sends local edits to the server and pulls newer changes from other devices. This guide says what to do when sync goes wrong.

## Check sync first

1. Open **Settings → Sync & devices**.
2. Read the status line. It says when this device last synced, or why it did not.
3. Read any waiting changes. They are listed by task or field name.
4. Click **Sync now**. The app also syncs when you return to the tab or reconnect to the internet.

Keep the browser tab open and do not clear site data while changes wait to send.

## Work offline

You can change your work while offline. The change stays in this browser and goes into the sync queue:

- Edits to an existing task, including its steps, notes, scores and dates.
- New tasks, created in any field.
- New fields, and edits to a field's name, emoji, description, colour or priority mix.
- Adding a note to a task, and deleting a note from a task.
- Deleting a task, deleting a field, and bulk delete of tasks.
- Undo right after an offline delete, as long as the delete has not synced yet.

A message says **“Saved on this device. It will sync when the connection returns.”** **Settings → Sync & devices** shows **“1 change waiting to send from this device”** and names the task or field. When you reconnect, click **Sync now**, or return to the tab. The app sends the waiting changes. If you made a new field and a task in it offline, the task goes into that field.

Do not sign out or clear browser storage while edits wait. The queue is stored in this browser.

If you reload the page while offline, reconnect and reload first, then click **Sync now**. The queued edits are kept for your account.

Other actions still need a connection. These include completing or reopening a task from the quick actions, moving or copying a task, ticking a step's check box in the task list, turning a note into a task or step, changing or snoozing a reminder, import, and AI changes. Without a connection they show an error.

## Resolve a conflict

Each task has a revision number. An edit carries the revision it started from. If another device saved a newer revision first, the server refuses the stale edit. The newer server version wins. This stops a silent overwrite.

- The **Sync** card says **“Another device changed the same item.”** It names the device whose version won.
- A message after saving says the newer version was kept.
- The winning version replaces the edit from this device. The two versions are not merged.
- To recover your side: read which device won, open the task, compare the details, re-enter anything missing, then click **Save task**. Copy your text before you sync if you need to keep it.
- Click **Dismiss** to clear the conflict notice.

## Restore from a backup

**Export before trouble:** open **Settings → Backup → Export to a file**. The JSON file holds the fields, tasks, steps, notes and links for the signed-in account, or for local mode.

**Add rows from a backup (keep current data):**

1. Open **Settings → Backup → Import from a file**.
2. Pick the exported JSON file.
3. Confirm the import. The app adds rows and skips row IDs that already exist.

Import keeps what is already there and does not overwrite current rows. A deleted task still has its row ID, so a plain import skips it too.

**Replace current data (restore a deleted task or an older version):**

1. Open **Settings → Backup → Replace current data…**.
2. Pick the exported JSON file.
3. Read the warning. Click **Replace current data** to confirm.

This removes every field, task, step, note and link in the account now, and puts the backup in its place. Deleted tasks in the backup come back. Tasks and edits that are not in the backup go away. Other signed-in devices lose them on their next sync. This cannot be undone, so export a backup of your current data first if you may need it. Use **Undo** right after a delete for a small mistake, or restore the SQLite file below for a full server restore.

**Full server restore:**

1. Check the backup file first: run `node scripts/restore-drill.mjs <path-to-app.db>`. It must print `[restore-drill] PASS: backup opens and passes the integrity check`.
2. Stop the server.
3. Copy the saved `app.db` into the data folder. Settings → Backup shows the folder path.
4. Remove any old `app.db-wal` and `app.db-shm` beside it.
5. Start the server, check `/health` returns `200` with `"status":"up"`, and check the log for errors.

A full SQLite restore also brings back orders, licences and the admin action log. Customer export files never include admin data. DEPLOYING.md has the exact Linux server commands and the full pass check.

## Sign out a lost device

On a device that is still signed in:

1. Open **Settings → Sync & devices**.
2. Find the lost device by its name.
3. Click **Revoke**.

The server ends that device's sessions and frees its seat. The lost device cannot sync again. On its next reload it runs in local mode and no longer shows the account data.

Also check these settings if the lost device was not trusted:

- **Settings → Agents:** revoke any agent tokens.
- **Settings → AI keys:** remove saved provider keys.
- **Settings → Licence:** ask support to revoke and reissue the licence key if it was exposed.

If no signed-in device is left: on the sign-in form, use **Reset devices** with your email. This signs every device out and frees every seat. You still need a new emailed sign-in link to enter.

Revoking does not erase data that was already cached on the lost device. It stops new access and sync.

## Automated test

`tests/sync-devices.spec.mjs` runs two isolated browser sessions against one real server. It covers:

- an online edit from one device reaching the other;
- an offline edit staying on the device, then syncing after reconnect;
- two devices editing the same task, with the conflict notice naming the winner;
- exporting a backup and importing it on a fresh server;
- revoking a lost device and checking that its session and account access are gone.

`tests/offline-queue.spec.mjs` covers the rest of the offline queue: a new task and a new field, a field edit, a note added and deleted, a task delete and a field delete. It checks that each one waits on the device and then reaches the other device.

`tests/backup-restore-server.test.mjs` copies `app.db` from one data folder to another and checks that orders, licences and the action log come back. `tests/restore-drill.test.mjs` checks that `scripts/restore-drill.mjs` passes on a good SQLite backup and fails on a corrupt or missing file.

Run them with:

```bash
npm run test:browser
```

The test uses separate browser contexts to act as two devices. For a final release check, also try the same steps on two physical devices when you can.
