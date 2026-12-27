$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
uv venv --python 3.12 .venv
if ($LASTEXITCODE) { exit $LASTEXITCODE }
uv pip install --python .venv/Scripts/python.exe -r requirements.txt
if ($LASTEXITCODE) { exit $LASTEXITCODE }
& .venv/Scripts/python.exe -c "from huggingface_hub import snapshot_download; snapshot_download('Systran/faster-whisper-base', local_dir='models/base')"
exit $LASTEXITCODE
