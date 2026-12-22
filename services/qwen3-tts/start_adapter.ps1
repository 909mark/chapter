param(
    [int]$Port = 5001,
    [string]$BindHost = "0.0.0.0",
    [string]$Language = "english"
)

$env:PYTHONIOENCODING = "utf-8"
$env:VK_LOADER_LAYERS_DISABLE = "~implicit~"
$env:GGML_VK_VISIBLE_DEVICES = "0"

& (Join-Path $PSScriptRoot ".venv\Scripts\python.exe") `
    (Join-Path $PSScriptRoot "kokoro_adapter.py") `
    --host $BindHost `
    --port $Port `
    --language $Language
