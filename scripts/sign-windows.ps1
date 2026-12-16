# Signs one Windows file. Tauri calls this for each file it signs:
# the app, the uninstaller and the installer.
#
# Two routes, picked by MTF_SIGN_MODE:
#   azure (default)  Azure Artifact Signing (formerly Trusted Signing).
#                    Needs MTF_SIGN_ENDPOINT, MTF_SIGN_ACCOUNT and MTF_SIGN_PROFILE.
#                    Azure sign-in comes from AZURE_TENANT_ID / AZURE_CLIENT_ID /
#                    AZURE_CLIENT_SECRET, or from an Azure CLI login (az login).
#   cert             A certificate in the Windows certificate store, for example an
#                    OV certificate on a hardware token or a cloud key service.
#                    Needs MTF_SIGN_THUMBPRINT, the SHA1 thumbprint of the cert.
param([Parameter(Mandatory = $true)][string]$File)

$ErrorActionPreference = 'Stop'

function Fail([string]$message) {
    Write-Host "sign-windows: $message" -ForegroundColor Red
    exit 1
}

if (-not (Test-Path -LiteralPath $File)) {
    Fail "file not found: $File"
}

$mode = $env:MTF_SIGN_MODE
if (-not $mode) { $mode = 'azure' }
$mode = $mode.Trim().ToLowerInvariant()
if ($mode -ne 'azure' -and $mode -ne 'cert') {
    Fail "MTF_SIGN_MODE is '$mode'. Use 'azure' (the default) or 'cert'."
}

# SignTool from the Windows SDK. The 20348 build does not work with the Azure signing library.
$signtool = $env:MTF_SIGNTOOL
if (-not $signtool) {
    $found = Get-ChildItem 'C:\Program Files (x86)\Windows Kits\10\bin' -Recurse -Filter signtool.exe -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -like '*\x64\signtool.exe' -and $_.FullName -notlike '*\10.0.20348.0\*' } |
        Sort-Object FullName -Descending |
        Select-Object -First 1
    if ($found) { $signtool = $found.FullName }
}
if (-not $signtool -or -not (Test-Path -LiteralPath $signtool)) {
    Fail "signtool.exe was not found. Install the Windows 10/11 SDK, or set MTF_SIGNTOOL to its full path."
}

if ($mode -eq 'cert') {
    $thumb = $env:MTF_SIGN_THUMBPRINT
    if (-not $thumb) {
        Fail "MTF_SIGN_MODE is 'cert' but MTF_SIGN_THUMBPRINT is not set. Set it to the certificate thumbprint (40 hex characters). See RELEASING.md."
    }
    $thumb = ($thumb -replace '\s', '').ToUpperInvariant()
    if ($thumb -notmatch '^[0-9A-F]{40}$') {
        Fail "MTF_SIGN_THUMBPRINT must be 40 hex characters (the SHA1 thumbprint), not '$thumb'."
    }
    & $signtool sign /v /fd SHA256 /sha1 $thumb /tr "http://timestamp.digicert.com" /td SHA256 $File
    $code = $LASTEXITCODE
    if ($code -ne 0) {
        Fail "SignTool did not sign $File (exit $code). Check that the certificate with thumbprint $thumb is in the Windows certificate store with its private key, and that the token or key service is open."
    }
}
else {
    $endpoint = $env:MTF_SIGN_ENDPOINT
    $account = $env:MTF_SIGN_ACCOUNT
    $profileName = $env:MTF_SIGN_PROFILE
    if (-not $endpoint -or -not $account -or -not $profileName) {
        Fail "Azure Artifact Signing is not set. Set MTF_SIGN_ENDPOINT, MTF_SIGN_ACCOUNT and MTF_SIGN_PROFILE (or set MTF_SIGN_MODE=cert for a certificate in the Windows store). See RELEASING.md."
    }

    # The Artifact Signing signing library, installed by the Client Tools package.
    $dlib = $env:MTF_SIGN_DLIB
    if (-not $dlib) {
        $candidates = @(
            'C:\Program Files\Microsoft\ArtifactSigningClientTools\bin\x64\Azure.CodeSigning.Dlib.dll',
            'C:\Program Files (x86)\Microsoft\ArtifactSigningClientTools\bin\x64\Azure.CodeSigning.Dlib.dll',
            'C:\Program Files\Microsoft\ArtifactSigningClientTools\bin\Azure.CodeSigning.Dlib.dll',
            'C:\Program Files (x86)\Microsoft\ArtifactSigningClientTools\bin\Azure.CodeSigning.Dlib.dll'
        )
        $dlib = $candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    }
    if (-not $dlib) {
        Fail "Azure.CodeSigning.Dlib.dll was not found. Install it: winget install -e --id Microsoft.Azure.ArtifactSigningClientTools. Or set MTF_SIGN_DLIB to its full path."
    }

    # SignTool reads the account details from a small JSON file.
    $metadata = Join-Path ([System.IO.Path]::GetTempPath()) ("mtf-sign-" + [System.Guid]::NewGuid().ToString() + ".json")
    $json = @{
        Endpoint               = $endpoint
        CodeSigningAccountName = $account
        CertificateProfileName = $profileName
    } | ConvertTo-Json
    [System.IO.File]::WriteAllText($metadata, $json, (New-Object System.Text.UTF8Encoding($false)))

    $code = 1
    try {
        & $signtool sign /v /fd SHA256 /tr "http://timestamp.acs.microsoft.com" /td SHA256 /dlib $dlib /dmdf $metadata $File
        $code = $LASTEXITCODE
    }
    finally {
        Remove-Item -LiteralPath $metadata -ErrorAction SilentlyContinue
    }

    if ($code -ne 0) {
        Fail "SignTool did not sign $File (exit $code). Check the Azure sign-in and that the account and profile names are right."
    }
}

Write-Host "sign-windows: signed $File"
