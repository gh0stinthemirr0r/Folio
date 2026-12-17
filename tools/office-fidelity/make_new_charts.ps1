# Makes a workbook with the newer kinds of chart, in real Excel, on made-up numbers, with Excel's own PDF to compare.
param([string]$Out)
$ErrorActionPreference = 'Stop'
$x = New-Object -ComObject Excel.Application
try {
  $x.Visible = $false; $x.DisplayAlerts = $false; $x.AutomationSecurity = 3
  $b = $x.Workbooks.Add()
  $types = @(
    @{ name = 'Waterfall'; type = 119; data = @(@('Start', 120), @('Sales', 80), @('Returns', -30), @('Costs', -55), @('Tax', -15), @('End', 100)) },
    @{ name = 'Funnel'; type = 123; data = @(@('Visited', 5000), @('Signed up', 3100), @('Tried', 1900), @('Bought', 700), @('Stayed', 300)) },
    @{ name = 'Treemap'; type = 117; data = @(@('Rent', 40), @('Food', 25), @('Travel', 15), @('Books', 8), @('Games', 7), @('Other', 5)) },
    @{ name = 'Sunburst'; type = 120; data = @(@('North', 30), @('South', 22), @('East', 18), @('West', 12)) },
    @{ name = 'Histogram'; type = 118; data = @(@('a', 3), @('b', 5), @('c', 7), @('d', 8), @('e', 9), @('f', 12), @('g', 13), @('h', 15), @('i', 15), @('j', 22), @('k', 25), @('l', 30)) },
    @{ name = 'Pareto'; type = 122; data = @(@('Late', 42), @('Damaged', 25), @('Wrong', 18), @('Lost', 9), @('Other', 6)) },
    @{ name = 'BoxWhisker'; type = 121; data = @(@('Group', 3), @('Group', 5), @('Group', 7), @('Group', 8), @('Group', 9), @('Group', 12), @('Group', 13), @('Group', 15), @('Group', 15), @('Group', 22), @('Group', 25), @('Group', 30)) }
  )
  $first = $true
  foreach ($t in $types) {
    if ($first) { $s = $b.Worksheets.Item(1); $first = $false } else { $s = $b.Worksheets.Add([Type]::Missing, $b.Worksheets.Item($b.Worksheets.Count)) }
    $s.Name = $t.name
    $s.Cells.Item(1, 1).Value2 = 'Name'; $s.Cells.Item(1, 2).Value2 = 'Value'
    $r = 2
    foreach ($row in $t.data) { $s.Cells.Item($r, 1).Formula = [string]$row[0]; $s.Cells.Item($r, 2).Formula = [string]$row[1]; $r++ }
    $range = $s.Range($s.Cells.Item(1, 1), $s.Cells.Item($r - 1, 2))
    [void]$range.Select
    $shape = $s.Shapes.AddChart2(-1, $t.type, 10, 210, 420, 300)
    $shape.Chart.SetSourceData($range)
    $shape.Chart.HasTitle = $true
    $shape.Chart.ChartTitle.Text = "$($t.name) of made-up numbers"
    "$($t.name): made"
  }
  $path = Join-Path $Out 'newcharts.xlsx'
  $b.SaveAs($path, 51)
  $b.ExportAsFixedFormat(0, (Join-Path $Out 'newcharts.excel.pdf'))
  $b.Close($false)
} finally { $x.Quit() | Out-Null }
