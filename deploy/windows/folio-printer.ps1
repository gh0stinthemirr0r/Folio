<#
.SYNOPSIS
  Adds a printer called "Folio PDF", so that anything that can print can make a PDF in Folio.

.DESCRIPTION
  Uses Windows' own "Microsoft Print To PDF" driver, sending its output to a file in a folder. The
  Folio desktop app looks in that folder and opens what arrives. On a server, `folio watch` can take
  the same folder.

  Windows' driver writes one file name per printer, so a job arriving before the last was picked up
  replaces it. The app picks up within two seconds. On a shared print server, use a queue per person.

  Run this in an elevated window. It changes the machine's printers, and -Uninstall takes them away.

.EXAMPLE
  .\folio-printer.ps1

.EXAMPLE
  .\folio-printer.ps1 -WhatIf

.EXAMPLE
  .\folio-printer.ps1 -Uninstall
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$Name = 'Folio PDF',
  [string]$Folder = (Join-Path $env:ProgramData 'Folio\print'),
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$driver = 'Microsoft Print To PDF'
$port = Join-Path $Folder 'incoming.pdf'

if ($Uninstall) {
  if (Get-Printer -Name $Name -ErrorAction SilentlyContinue) {
    if ($PSCmdlet.ShouldProcess($Name, 'Remove the printer')) { Remove-Printer -Name $Name }
  }
  if (Get-PrinterPort -Name $port -ErrorAction SilentlyContinue) {
    if ($PSCmdlet.ShouldProcess($port, 'Remove the port')) { Remove-PrinterPort -Name $port }
  }
  return
}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $WhatIfPreference -and -not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Adding a printer needs an elevated window.'
}
if (-not (Get-PrinterDriver -Name $driver -ErrorAction SilentlyContinue)) {
  throw "Windows' `"$driver`" driver is not on this machine. Turn on the feature called Microsoft Print to PDF, then run this again."
}

if ($PSCmdlet.ShouldProcess($Folder, 'Create the folder, where people can pick up what they print')) {
  New-Item -ItemType Directory -Force -Path $Folder | Out-Null
  # The print service writes here, and the person's own copy of Folio takes files away.
  & icacls.exe $Folder /grant '*S-1-5-32-545:(OI)(CI)M' /T /Q | Out-Null
}
if (-not (Get-PrinterPort -Name $port -ErrorAction SilentlyContinue)) {
  if ($PSCmdlet.ShouldProcess($port, 'Add a port that writes to this file')) { Add-PrinterPort -Name $port }
}
if (-not (Get-Printer -Name $Name -ErrorAction SilentlyContinue)) {
  if ($PSCmdlet.ShouldProcess($Name, 'Add the printer')) { Add-Printer -Name $Name -DriverName $driver -PortName $port }
}
Write-Output "Printer '$Name' writes to $port"
