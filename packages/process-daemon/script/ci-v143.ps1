$ErrorActionPreference = 'Stop'
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.ARM64 -property installationPath
if (!$vs) { throw 'Visual Studio ARM64 tools not found' }
$installer = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/setup.exe'
$installerArgs = @('modify', '--installPath', ('"' + $vs + '"'), '--quiet', '--norestart', '--add', 'Microsoft.VisualStudio.Component.VC.14.44.17.14.ARM64', '--add', 'Microsoft.VisualStudio.Component.VC.14.44.17.14.x86.x64')
$process = Start-Process -FilePath $installer -ArgumentList $installerArgs -Wait -PassThru -WindowStyle Hidden
if ($process.ExitCode -notin @(0, 3010)) { throw "Visual Studio installer failed: $($process.ExitCode)" }
$tools = Join-Path $vs 'VC/Tools/MSVC'
$version = Get-ChildItem -LiteralPath $tools -Directory | Where-Object { $_.Name -like '14.44.*' } | Sort-Object Name -Descending | Select-Object -First 1
if (!$version -or !(Test-Path (Join-Path $version.FullName 'lib/arm64/libcmt.lib'))) { throw 'MSVC 14.44 ARM64 libraries not found' }
# Zig discovers the default tools version through this file on the ephemeral runner.
[IO.File]::WriteAllText((Join-Path $vs 'VC/Auxiliary/Build/Microsoft.VCToolsVersion.default.txt'), $version.Name)
Write-Output "Selected MSVC $($version.Name) for Zig"
