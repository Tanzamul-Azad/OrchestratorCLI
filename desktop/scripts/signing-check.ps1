# Use only an explicitly selected signing identity. Never import a key or alter trust.
param([string]$Installer, [string]$Application)
$ErrorActionPreference = 'Stop'
$thumb = $env:ORCHESTRATOR_CERT_THUMBPRINT
if ($thumb -notmatch '^[0-9a-f]{40}$') {
    throw 'Set ORCHESTRATOR_CERT_THUMBPRINT to the public thumbprint of a trusted code-signing certificate.'
}
$cert = Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert |
    Where-Object { $_.Thumbprint -eq $thumb -and $_.HasPrivateKey }
if (!$cert -or $cert.Subject -eq $cert.Issuer -or !$cert.Verify()) {
    throw 'A currently valid CA-issued code-signing identity with a private key is required.'
}
if (!$Installer -and !$Application) { return }
foreach ($file in $Installer, $Application) {
    $sig = Get-AuthenticodeSignature -LiteralPath $file
    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Thumbprint -ne $thumb -or !$sig.TimeStamperCertificate) {
        throw "Expected a valid timestamped Authenticode signature from the selected publisher on $file"
    }
}
