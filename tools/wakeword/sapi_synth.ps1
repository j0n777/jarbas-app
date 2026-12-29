# Held-out test voices from the OTHER TTS engines Windows ships (never used for training): SAPI "Microsoft Maria Desktop"
# (pt-BR), "Microsoft Zira Desktop" (en-US) and, through Windows.Media.SpeechSynthesis (OneCore), "Microsoft Daniel"
# (pt-BR) when installed. Reads a UTF-8 JSON array of {id, text}, writes <OutDir>\<voice>\<rate>\<id>.wav (16-bit PCM,
# the engine's native rate; generate_factory.py resamples to 16 kHz). Everything stays in -OutDir.
param(
  [Parameter(Mandatory)][string]$TextsFile,
  [Parameter(Mandatory)][string]$OutDir,
  [int[]]$Rates = @(-2, 0, 2)
)
$ErrorActionPreference = 'Stop'
$OutDir = (Resolve-Path -LiteralPath (New-Item -ItemType Directory -Force $OutDir)).ProviderPath  # .NET resolves relative paths against the process directory, not this one
$items = Get-Content -Raw -Encoding UTF8 $TextsFile | ConvertFrom-Json
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$voices = $synth.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object { $_.VoiceInfo.Name }
foreach ($v in $voices) {
  $short = ($v -replace '[^A-Za-z0-9]+', '_').Trim('_')
  foreach ($rate in $Rates) {
    $dir = Join-Path $OutDir "$short\r$rate"
    New-Item -ItemType Directory -Force $dir | Out-Null
    $synth.SelectVoice($v)
    $synth.Rate = $rate
    foreach ($it in $items) {
      $path = Join-Path $dir "$($it.id).wav"
      if (Test-Path $path) { continue }
      $synth.SetOutputToWaveFile($path)
      $synth.Speak([string]$it.text)
      $synth.SetOutputToNull()
    }
  }
}
# OneCore voices (Daniel pt-BR, ...): WinRT from Windows PowerShell 5.1
try {
  [void][Windows.Media.SpeechSynthesis.SpeechSynthesizer, Windows.Media.SpeechSynthesis, ContentType = WindowsRuntime]
  [void][Windows.Storage.Streams.DataReader, Windows.Storage.Streams, ContentType = WindowsRuntime]
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
  function Await($op, [Type]$type) {
    $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
    $t.Wait(-1) | Out-Null
    $t.Result
  }
  $one = New-Object Windows.Media.SpeechSynthesis.SpeechSynthesizer
  foreach ($vi in [Windows.Media.SpeechSynthesis.SpeechSynthesizer]::AllVoices) {
    if ($vi.Language -notlike 'pt-*' -and $vi.Language -notlike 'en-*' -and $vi.Language -notlike 'es-*') { continue }
    $short = ('OC_' + ($vi.DisplayName -replace '[^A-Za-z0-9]+', '_')).Trim('_')
    $one.Voice = $vi
    $dir = Join-Path $OutDir "$short\r0"
    New-Item -ItemType Directory -Force $dir | Out-Null
    foreach ($it in $items) {
      $path = Join-Path $dir "$($it.id).wav"
      if (Test-Path $path) { continue }
      $stream = Await ($one.SynthesizeTextToStreamAsync([string]$it.text)) ([Windows.Media.SpeechSynthesis.SpeechSynthesisStream])
      $reader = New-Object Windows.Storage.Streams.DataReader($stream)
      [void](Await ($reader.LoadAsync([uint32]$stream.Size)) ([uint32]))
      $bytes = New-Object byte[] $stream.Size
      $reader.ReadBytes($bytes)
      [System.IO.File]::WriteAllBytes($path, $bytes)
    }
  }
} catch { Write-Host "OneCore voices skipped: $($_.Exception.Message)" }
Write-Host 'sapi_synth done'
