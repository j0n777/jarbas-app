# Creates tools/wakeword/.venv with Python 3.11 and installs requirements.txt with --require-hashes, wheels only.
# -InstallPython: when Python 3.11 is missing, installs it with "py install 3.11" (Python install manager, under
#   %LOCALAPPDATA%) — the app's "Preparar ambiente" passes it, after telling the user.
# -Compile (maintenance only): regenerates requirements.txt (with hashes) from requirements.in using pip-tools.
param([switch]$Compile, [switch]$InstallPython)
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

function Invoke-Checked([string]$what, [scriptblock]$cmd) {
  # native tools write notices to stderr; Windows PowerShell would turn those into errors, so judge by the exit code
  $ErrorActionPreference = 'Continue'
  & $cmd 2>&1 | ForEach-Object { "$_" }
  if ($LASTEXITCODE -ne 0) { throw "$what failed (exit $LASTEXITCODE)" }
}

$py = & py -V:3.11 -c "import sys; print(sys.executable)"
if ($LASTEXITCODE -ne 0) {
  if (-not $InstallPython) { throw 'Python 3.11 not found: run "py install 3.11" first (or ./setup.ps1 -InstallPython).' }
  Invoke-Checked 'py install 3.11' { & py install 3.11 }
  $py = & py -V:3.11 -c "import sys; print(sys.executable)"
  if ($LASTEXITCODE -ne 0) { throw 'Python 3.11 still not found after "py install 3.11".' }
}
if (-not (Test-Path .venv)) { Invoke-Checked 'venv' { & $py -m venv .venv } }
$venvPy = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
if ($Compile) {
  Invoke-Checked 'pip-tools install' { & $venvPy -m pip install pip-tools==7.4.1 }
  Invoke-Checked 'pip-compile' { & $venvPy -m piptools compile --generate-hashes --allow-unsafe --output-file requirements.txt requirements.in }
}
if (-not (Test-Path requirements.txt)) { throw 'requirements.txt missing: run ./setup.ps1 -Compile' }
Invoke-Checked 'pip install' { & $venvPy -m pip install --require-hashes --only-binary :all: -r requirements.txt }
Invoke-Checked 'import check' { & $venvPy -c "import numpy, scipy, soundfile, onnx, onnxruntime; print('ok')" }
