param([Parameter(Mandatory=$true)][ValidateSet('Protect','Unprotect')][string]$Operation)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$stream = [IO.MemoryStream]::new()
$bytes = $null
$result = $null
try {
    [Console]::OpenStandardInput().CopyTo($stream)
    $bytes = $stream.ToArray()
    $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
    if ($Operation -eq 'Protect') {
        $result = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, $scope)
    } else {
        $result = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, $scope)
    }
    $outStream = [Console]::OpenStandardOutput()
    $outStream.Write($result, 0, $result.Length)
    $outStream.Flush()
} finally {
    $stream.Dispose()
    if ($null -ne $bytes) { [Array]::Clear($bytes, 0, $bytes.Length) }
    if ($null -ne $result) { [Array]::Clear($result, 0, $result.Length) }
}
