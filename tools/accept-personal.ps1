param(
    [string]$Exe = "",
    [string]$Scenarios = "personalStartup,personalPickerAppearance,personalNativeSelection,personalDrafts,personalQueue,personalHistory,chatStream,compareRun,imageGen,mcpToolCall,sidebar,backup,importRoundTrip,personalReviewRequests,personalReviewDraftAndWrites,personalReviewSummary,personalReviewSettings",
    [int]$MockPort = 18791,
    [int]$InspectorPort = 19372
)

$ErrorActionPreference = "Stop"
$project = Split-Path -Parent $PSScriptRoot
if (!$Exe) { $Exe = Join-Path $project "acceptance\fuyu-acceptance.exe" }
$Exe = (Resolve-Path -LiteralPath $Exe).Path
if ((Split-Path -Leaf $Exe) -ne "fuyu-acceptance.exe") {
    throw "Use the isolated fuyu-acceptance.exe build."
}

$running = Get-Process fuyu-acceptance -ErrorAction SilentlyContinue
if ($running) { throw "Exit the previous acceptance app from its tray before running again." }

$fixture = Join-Path ([Environment]::GetFolderPath("ApplicationData")) "com.floatai.personal.acceptance"
if (Test-Path -LiteralPath $fixture) {
    $previous = "$fixture.previous.$([Guid]::NewGuid().ToString('N'))"
    Move-Item -LiteralPath $fixture -Destination $previous
}
New-Item -ItemType Directory -Path $fixture | Out-Null
$config = @{
    providers = @(@{
        id = "acceptance-mock"
        name = "Acceptance mock"
        baseUrl = "http://127.0.0.1:$MockPort/v1"
        models = @(@{ key = "mock-model"; favorite = $false }, @{ key = "mock-model-mini"; favorite = $false })
        isPreset = $false
    })
    defaultProviderId = "acceptance-mock"
    defaultModelKey = "mock-model"
    imageProviderId = "acceptance-mock"
    imageModel = "mock-image"
    shortcut = "Ctrl+Alt+Shift+F9"
    quickActionShortcut = "Ctrl+Alt+Shift+F10"
    expanded = $true
    roles = @()
    skills = @()
    hideOnBlur = $false
    checkUpdatesOnStart = $false
    contextBudgetTokens = 8000
}
$utf8 = New-Object System.Text.UTF8Encoding($false)
[IO.File]::WriteAllText((Join-Path $fixture "providers.json"), ($config | ConvertTo-Json -Depth 6), $utf8)

Push-Location $project
$mock = $null
try {
    $node = (Get-Command node.exe).Source
    $mock = Start-Process -PassThru -FilePath $node `
        -ArgumentList @("tools/mock-model-server.mjs", "$MockPort", "--acceptance") `
        -RedirectStandardOutput (Join-Path $fixture "mock.log") `
        -RedirectStandardError (Join-Path $fixture "mock-errors.log")
    $ready = $false
    for ($attempt = 0; $attempt -lt 30 -and !$ready; $attempt++) {
        if ($mock.HasExited) { throw "The local model server exited before it was ready." }
        try {
            $response = Invoke-RestMethod -Uri "http://127.0.0.1:$MockPort/acceptance/requests" -TimeoutSec 1
            $ready = $response.PSObject.Properties.Name -contains "observed"
        } catch {
            Start-Sleep -Milliseconds 150
        }
    }
    if (!$ready) { throw "The local model server did not become ready." }

    Write-Host "Test data and mock log: $fixture"
    & $node tools/drive-app.mjs "--exe=$Exe" "--scenario=$Scenarios" "--port=$InspectorPort" "--mockPort=$MockPort" --acceptance
    $result = $LASTEXITCODE
    if ($result -ne 0) { throw "Desktop acceptance failed with exit code $result." }
} finally {
    if ($mock -and !$mock.HasExited) { Stop-Process -Id $mock.Id }
    Pop-Location
}
