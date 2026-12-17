<#
.SYNOPSIS
  Registers Folio's thumbnails and preview pane for PDF files in File Explorer, for all users.

.DESCRIPTION
  Put FolioShell.dll next to Folio.exe, then run this in an elevated window. -Uninstall reverses it.
  Explorer may need restarting to notice, and it keeps thumbnails it has already made.

.EXAMPLE
  .\register-shell.ps1 -Dll 'C:\Program Files\Folio\FolioShell.dll' -WhatIf
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [Parameter(Mandatory = $true)][string]$Dll,
  [string]$Renderer,
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$thumbnail = '{3B3C3A55-6E0D-4B41-9C4A-5F2B8EC4F2A1}'
$preview = '{8D6D9C1E-2F64-4A55-9D3E-7D1B0C6A42B7}'
$thumbnailHandler = '{e357fccd-a995-4576-b01f-234630154e96}'
$previewHandler = '{8895b1c6-b41f-4c1c-a562-0d564250836f}'
$previewHost = '{6d2b5079-2f0b-48dd-ab7f-97cec514d30b}'
$classes = 'HKLM:\SOFTWARE\Classes'
$regasm = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\RegAsm.exe'

function Set-Default([string]$Path, [string]$Value) {
  if ($PSCmdlet.ShouldProcess($Path, "Set to $Value")) {
    New-Item -Path $Path -Force | Out-Null
    Set-ItemProperty -Path $Path -Name '(default)' -Value $Value
  }
}

if ($Uninstall) {
  foreach ($k in "$classes\.pdf\ShellEx\$thumbnailHandler", "$classes\.pdf\ShellEx\$previewHandler") {
    if ((Test-Path $k) -and $PSCmdlet.ShouldProcess($k, 'Remove')) { Remove-Item $k -Recurse }
  }
  $list = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\PreviewHandlers'
  if ($PSCmdlet.ShouldProcess($list, "Remove $preview")) { Remove-ItemProperty -Path $list -Name $preview -ErrorAction SilentlyContinue }
  if ($PSCmdlet.ShouldProcess($Dll, 'Unregister')) { & $regasm /nologo /unregister $Dll | Out-Null }
  return
}

if (-not (Test-Path $Dll)) { throw "There is no file at $Dll. Build it with build.cmd." }
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $WhatIfPreference -and -not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Registering handlers for all users needs an elevated window.'
}

if ($PSCmdlet.ShouldProcess($Dll, 'Register with COM')) { & $regasm /nologo /codebase $Dll | Out-Null }
Set-Default "$classes\.pdf\ShellEx\$thumbnailHandler" $thumbnail
Set-Default "$classes\.pdf\ShellEx\$previewHandler" $preview
if ($PSCmdlet.ShouldProcess("$classes\CLSID\$preview", 'Run the preview in the system preview host')) {
  Set-ItemProperty -Path "$classes\CLSID\$preview" -Name 'AppID' -Value $previewHost
  New-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\PreviewHandlers' -Name $preview -Value 'Folio PDF preview' -PropertyType String -Force | Out-Null
}
if ($Renderer -and $PSCmdlet.ShouldProcess('HKLM:\SOFTWARE\Folio\Shell', "Draw pages with $Renderer")) {
  New-Item -Path 'HKLM:\SOFTWARE\Folio\Shell' -Force | Out-Null
  Set-ItemProperty -Path 'HKLM:\SOFTWARE\Folio\Shell' -Name 'Renderer' -Value $Renderer
}
Write-Output 'Registered. Restart Explorer for it to take effect.'
