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

1. Run the release check:

   ```bash
   npm run release:check
   ```

   This runs the server tests and the browser smoke test. Do not build a release
   if either one fails.
2. Raise the version in three files, all to the same number:
   `package.json`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`.
3. Build a signed installer. In Git Bash:

   ```bash
   export TAURI_SIGNING_PRIVATE_KEY="$USERPROFILE/.tauri/mr-taskfield.key"
   export TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""
   npm run desktop:release
   ```

   This writes `src-tauri/target/release/bundle/nsis/Mr. TaskField_<version>_x64-setup.exe`
   and a `.sig` file next to it. The `.sig` is the proof that you made the installer.
   For a Windows-signed installer, use `npm run desktop:release-signed` instead
   (see "Windows code signing" below).
4. Make the feed file. The script refuses to run without the installer and the
   signature:

   ```bash
   npm run desktop:latest-json -- "What changed in this version"
   ```

   It writes `release/latest.json`. It also copies the installer and `.sig`
   without spaces in their names (`Mr.TaskField_...`), because GitHub changes
   spaces to dots in file names it uploads.
5. Publish. The script prints the exact command:

   ```bash
   gh release create v0.0.2 "release/Mr.TaskField_0.0.2_x64-setup.exe" \
     "release/Mr.TaskField_0.0.2_x64-setup.exe.sig" release/latest.json \
     --title "v0.0.2" --notes "What changed"
   ```

   Upload all three files: the installer, the `.sig`, and `latest.json`.

## Windows code signing (SmartScreen)

Each release carries two different signatures:

- The Tauri updater signature (`.sig`, made with the key in
  `%USERPROFILE%\.tauri\mr-taskfield.key`) lets the app accept an update. It does
  nothing for SmartScreen.
- A Windows code signature names the publisher in the SmartScreen prompt and lets
  publisher reputation build across releases.

Signing does not remove the SmartScreen warning at once. Since 2024 no certificate
kind, EV included, gives an instant bypass. A new signed installer can still warn
until its publisher and file hash build reputation. Sign every release with the
same identity so the reputation carries over.

This setup uses Microsoft Azure Artifact Signing (it was called Trusted Signing).

### One-time setup (by hand)

1. Get an Azure subscription and an Artifact Signing account with a certificate
   profile. Identity validation is part of this. Check who can join: individual
   developers in the USA and Canada; organizations in the USA, Canada, the EU and
   the UK.
2. Give your sign-in the "Artifact Signing Certificate Profile Signer" role.
3. Let the signing tool sign in to Azure. Pick one:
   - Make an app registration (a login for programs) and set `AZURE_TENANT_ID`,
     `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET`.
   - Or install the Azure CLI (`winget install Microsoft.AzureCLI`) and run
     `az login`.
4. Install the Artifact Signing Client Tools:
   `winget install -e --id Microsoft.Azure.ArtifactSigningClientTools`.
   SignTool is already in the Windows SDK on this machine.
5. Set three values: `MTF_SIGN_ENDPOINT` (for example
   `https://eus.codesigning.azure.net`), `MTF_SIGN_ACCOUNT`, and
   `MTF_SIGN_PROFILE` (the certificate profile name).

The Basic plan costs about $9.99 a month for 5,000 signatures.

### Signing routes

`scripts/sign-windows.ps1` has two routes, picked by `MTF_SIGN_MODE`:

- `azure` (the default): Azure Artifact Signing, as set up above.
- `cert`: a certificate that is already in the Windows certificate store. This
  works for an OV certificate from a CA (for example SSL.com, Certum, DigiCert or
  Sectigo) when its private key is on a hardware token or in the CA's cloud
  signing service. Install the token or key client so the certificate and its
  private key show up in the store. Do not pay more for EV: it no longer skips
  SmartScreen.

  Set `MTF_SIGN_MODE=cert` and `MTF_SIGN_THUMBPRINT` to the 40 hex character SHA1
  thumbprint of the certificate. To find it, open `certmgr.msc`, look under
  Personal → Certificates, open the certificate, and read the Thumbprint on the
  Details tab. The timestamp server is `http://timestamp.digicert.com`.

### Build a signed release

Use the same Tauri signing key as before, plus the three `MTF_SIGN_*` values:

```bash
export TAURI_SIGNING_PRIVATE_KEY="$USERPROFILE/.tauri/mr-taskfield.key"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""
export MTF_SIGN_ENDPOINT="https://eus.codesigning.azure.net"
export MTF_SIGN_ACCOUNT="your-account"
export MTF_SIGN_PROFILE="your-profile"
npm run desktop:release-signed
```

For the `cert` route, set `MTF_SIGN_MODE=cert` and `MTF_SIGN_THUMBPRINT` instead
of the three Azure values:

```bash
export TAURI_SIGNING_PRIVATE_KEY="$USERPROFILE/.tauri/mr-taskfield.key"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""
export MTF_SIGN_MODE="cert"
export MTF_SIGN_THUMBPRINT="A1B1A2B2A3B3A4B4A5B5A6B6A7B7A8B8A9B9A0B0"
npm run desktop:release-signed
```

`desktop:release-signed` adds `src-tauri/tauri.signing.conf.json`. That file sets
`bundle.windows.signCommand`, so Tauri runs `scripts/sign-windows.ps1` on the app,
the uninstaller and the installer. `desktop:release` still makes an unsigned
installer.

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
