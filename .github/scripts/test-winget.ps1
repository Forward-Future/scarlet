# One scenario per disposable Windows runner. Never install into a developer's profile.
param(
    [Parameter(Mandatory)][string] $Manifest,
    [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+$')][string] $Version,
    [Parameter(Mandatory)][ValidateSet('validate','install','user-upgrade','machine-upgrade')][string] $Scenario
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:RUNNER_OS -ne 'Windows' -or [Environment]::OSVersion.Version.Build -lt 26100) {
    throw 'Run this check on a disposable GitHub-hosted Windows Server 2025 runner.'
}
if (!(Test-Path -LiteralPath $Manifest -PathType Container)) { throw 'Expected a multi-file manifest directory.' }
$Manifest = (Resolve-Path -LiteralPath $Manifest).Path

# Older Server images can have an App Installer that predates the manifest schema.
function Test-WinGetVersion {
    if (!(Get-Command winget.exe -ErrorAction SilentlyContinue)) { return $false }
    try { $client = winget.exe --version } catch { return $false }
    return $LASTEXITCODE -eq 0 -and $client -match '^v(\d+\.\d+\.\d+)' -and [version]$Matches[1] -ge [version]'1.28.0'
}
# Install Microsoft's current bundle directly. The inbox bundle on some hosted images cannot re-register.
if (!(Test-WinGetVersion)) {
    $release = 'https://github.com/microsoft/winget-cli/releases/download/v1.30.320'
    function Get-WinGetAsset([string] $Name, [string] $Hash) {
        $target = Join-Path $env:RUNNER_TEMP $Name
        curl.exe -fsSL --retry 3 "$release/$Name" -o $target
        if ($LASTEXITCODE -ne 0 -or (Get-FileHash -LiteralPath $target).Hash -ne $Hash) { throw "Could not verify $Name." }
        return $target
    }
    $deps = Get-WinGetAsset 'DesktopAppInstaller_Dependencies.zip' '30201a7a84d2204ec2f22729794f86f726cde5c6f33437d1e54a2bc113b500a0'
    $bundle = Get-WinGetAsset 'Microsoft.DesktopAppInstaller_8wekyb3d8bbwe.msixbundle' 'b2e5161a4e767b18965712a709ddb1b9c01e277a315deb0e125637fa2e627a3c'
    $folder = Join-Path $env:RUNNER_TEMP 'winget-dependencies'
    Expand-Archive -LiteralPath $deps -DestinationPath $folder
    $packages = (Get-ChildItem -Path "$folder\x64\*.appx").FullName
    Add-AppxPackage -Path $bundle -DependencyPath $packages
    # The app execution alias can lag behind registration. Prefer the installed executable.
    $location = (Get-AppxPackage -Name Microsoft.DesktopAppInstaller).InstallLocation
    $env:PATH = "$location;$env:LOCALAPPDATA\Microsoft\WindowsApps;$env:PATH"
    for ($attempt = 0; $attempt -lt 15 -and !(Test-WinGetVersion); $attempt++) { Start-Sleep -Seconds 2 }
    if (!(Test-WinGetVersion)) { throw "WinGet 1.28 or newer is required. App Installer path: $location" }
}
winget.exe --version
winget.exe validate --manifest $Manifest --disable-interactivity
if ($LASTEXITCODE -ne 0) { throw "WinGet validation failed ($LASTEXITCODE)." }
if ($Scenario -eq 'validate') { return }

$machine = $Scenario -ne 'user-upgrade'
$scope = if ($machine) { 'machine' } else { 'user' }
$uninstall = 'Microsoft\Windows\CurrentVersion\Uninstall'
function Get-ScarletEntries {
    foreach ($root in 'HKCU:\Software', 'HKLM:\Software', 'HKLM:\Software\WOW6432Node') {
        if (!(Test-Path -LiteralPath "$root\$uninstall")) { continue }
        Get-ItemProperty -Path "$root\$uninstall\*" | Where-Object { $_.DisplayName -in 'Scarlet','Scarlet Early Access' }
    }
}
function Assert-ScarletInstall([string] $Expected) {
    $entries = @(Get-ScarletEntries)
    if ($entries.Count -ne 1 -or $entries[0].DisplayName -ne 'Scarlet') {
        throw 'Expected exactly one stable installation and no Early Access entry.'
    }
    $entry = $entries[0]
    $dir = if ($machine) { "$env:ProgramFiles\Scarlet" } else { "$env:LOCALAPPDATA\Scarlet" }
    $target = if ($machine) { 'HKEY_LOCAL_MACHINE' } else { 'HKEY_CURRENT_USER' }
    if ($entry.PSParentPath -notlike "*::${target}\Software\$uninstall" -or
        $entry.Publisher -ne 'Forward Future' -or $entry.DisplayVersion -ne $Expected -or
        $entry.InstallLocation.Trim('"','\') -ne $dir -or
        ($machine -and $entry.WindowsInstaller -ne 1) -or (!$machine -and $entry.PSChildName -ne 'Scarlet')) {
        throw "Incorrect $scope installation for $Expected at $($entry.PSPath)."
    }
    $app = Get-Item -LiteralPath "$dir\scarlet-desktop.exe"
    if ($app.VersionInfo.ProductVersion -notin $Expected,"$Expected.0") { throw 'The installed Scarlet executable has the wrong version.' }
    Write-Host "Verified Scarlet $Expected ($scope) in $dir."
}

if (@(Get-ScarletEntries).Count) { throw 'This runner already has Scarlet installed.' }
if ($Scenario -ne 'install') {
    $previous = '0.1.1241'
    if ([version]$Version -le [version]$previous) { throw "Expected a release newer than $previous." }
    if ($machine) {
        $suffix = '.msi'
        $hash = 'ae9c555e6c0ac5c71cee6266f5f0a6536612b931f1931cde004f51f0aafe61a7'
    } else {
        $suffix = '-Setup.exe'
        $hash = 'f25c49e2ef6c106f522f4cc4f31960765e71f5f10935da3dfc19e0df77de081e'
    }
    $name = "Scarlet-$previous-Windows-x64$suffix"
    $file = Join-Path $env:RUNNER_TEMP $name
    Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/Forward-Future/scarlet/releases/download/v$previous/$name" -OutFile $file
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $hash) { throw 'Previous installer hash mismatch.' }
    $process = if ($machine) {
        Start-Process msiexec.exe -ArgumentList "/i `"$file`" /qn /norestart" -WindowStyle Hidden -Wait -PassThru
    } else {
        Start-Process $file -ArgumentList '/S' -WindowStyle Hidden -Wait -PassThru
    }
    if ($process.ExitCode -ne 0) { throw "Previous installer exited with $($process.ExitCode)." }
    Assert-ScarletInstall $previous
}

winget.exe settings --enable LocalManifestFiles --disable-interactivity
if ($LASTEXITCODE -ne 0) { throw "Could not enable local manifests ($LASTEXITCODE)." }
# For a local manifest the unsigned Setup may wait for a desktop prompt. Have WinGet select and verify
# its download, then test the official release independently and compare the two files before installation.
if ($Scenario -eq 'user-upgrade') {
    $folder = Join-Path $env:RUNNER_TEMP 'selected'
    winget.exe download --manifest $Manifest --scope user --download-directory $folder --skip-dependencies --accept-package-agreements --accept-source-agreements --disable-interactivity
    if ($LASTEXITCODE -ne 0) { throw "WinGet download failed ($LASTEXITCODE)." }
    $selected = @(Get-ChildItem -LiteralPath $folder -Recurse -Filter '*.exe')
    if ($selected.Count -ne 1) { throw 'Expected exactly one Setup executable.' }
    $name = "Scarlet-$Version-Windows-x64-Setup.exe"
    $setup = Join-Path $env:RUNNER_TEMP $name
    curl.exe -fsSL --retry 3 "https://github.com/Forward-Future/scarlet/releases/download/v$Version/$name" -o $setup
    if ($LASTEXITCODE -ne 0 -or (Get-FileHash -LiteralPath $setup).Hash -ne (Get-FileHash -LiteralPath $selected[0].FullName).Hash) {
        throw 'The WinGet download differs from the published Setup executable.'
    }
    $process = Start-Process -FilePath $setup -ArgumentList '/S /UPDATE' -WindowStyle Hidden -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "Setup exited with $($process.ExitCode)." }
    Assert-ScarletInstall $Version
    # WinGet only returns UPDATE_NOT_APPLICABLE after finding exactly one installed package.
    winget.exe upgrade --manifest $Manifest --silent --disable-interactivity --accept-package-agreements --accept-source-agreements
    if ($LASTEXITCODE -ne 0x8A15002B) { throw "WinGet did not recognize the current version ($LASTEXITCODE)." }
    exit 0
}

winget.exe install --manifest $Manifest --scope machine --silent --disable-interactivity --accept-package-agreements --accept-source-agreements --dependency-source winget
if ($LASTEXITCODE -ne 0) { throw "WinGet $Scenario failed ($LASTEXITCODE)." }
Assert-ScarletInstall $Version
