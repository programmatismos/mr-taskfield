# Publishing a desktop release

The app checks one file for a newer version. That file is `latest.json`, and it
points at a signed installer. Nobody can install an update that is not signed with
your private key.

## One time only

1. The signing key pair already exists: `%USERPROFILE%\.tauri\mr-taskfield.key`
   (private) and `.pub` (public). Copy both to a safe place. If the private key is
   lost, no future update can install.
2. The public key is in `src-tauri/tauri.conf.json` under `plugins.updater.pubkey`.
3. Put your real GitHub repo in `plugins.updater.endpoints`. The placeholder
   `OWNER/mr-taskfield` must go. The address must end with
   `releases/latest/download/latest.json`.
4. Create the GitHub repo. A release is a tag plus files.

## For each release

1. Raise the version in three files, all to the same number:
   `package.json`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`.
2. Build a signed installer. In Git Bash:

   ```bash
   export TAURI_SIGNING_PRIVATE_KEY="$USERPROFILE/.tauri/mr-taskfield.key"
   export TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""
   npm run desktop:release
   ```

   This writes `src-tauri/target/release/bundle/nsis/Mr. TaskField_<version>_x64-setup.exe`
   and a `.sig` file next to it. The `.sig` is the proof that you made the installer.
3. Make the feed file. The script refuses to run without the installer and the
   signature:

   ```bash
   npm run desktop:latest-json -- "What changed in this version"
   ```

   It writes `release/latest.json`. It also copies the installer and `.sig`
   without spaces in their names (`Mr.TaskField_...`), because GitHub changes
   spaces to dots in file names it uploads.
4. Publish. The script prints the exact command:

   ```bash
   gh release create v0.0.2 "release/Mr.TaskField_0.0.2_x64-setup.exe" \
     "release/Mr.TaskField_0.0.2_x64-setup.exe.sig" release/latest.json \
     --title "v0.0.2" --notes "What changed"
   ```

   Upload all three files: the installer, the `.sig`, and `latest.json`.

## How the update reaches a person

- Each start, and any time from **App → Check for updates…**, the app reads the feed.
- A newer version asks: "Version X is ready. Install it now?"
- Yes downloads the installer, checks the signature against the public key,
  installs it, and restarts the app.
- No, or a failed check, leaves the app as it is. Every step goes to
  `%APPDATA%\com.mrtaskfield.taskfield\desktop.log`.
- The address `.../releases/latest/download/latest.json` always points at the
  newest release, so nobody needs a new build to learn about an update.

## Test it before you tell anyone

You cannot install a real update without replacing the app on the machine, so test
the check first:

1. Serve a test feed. Copy `release/latest.json`, change `version` to a higher one,
   and serve the folder: `npx serve release`.
2. Start the app with `MTF_UPDATE_ENDPOINT=http://127.0.0.1:3000/latest.json`.
   The app finds the newer version and asks to install it.
3. Compare `desktop.log` with what you expected.

Do a full install test once, on a machine where you can lose the install.
