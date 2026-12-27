param(
    [string]$ToolRoot = "$env:LOCALAPPDATA\VathaBuildTools",
    [string]$SdkRoot = "$ToolRoot\sdk",
    [string]$JavaHome,
    [switch]$Publish
)

$ErrorActionPreference = 'Stop'
if (-not $JavaHome) {
    $JavaHome = (Get-ChildItem -LiteralPath $ToolRoot -Directory -Filter 'jdk-*' |
        Sort-Object Name -Descending | Select-Object -First 1).FullName
}
$env:JAVA_HOME = $JavaHome
$platform = Join-Path $SdkRoot 'platforms\android-35\android.jar'
$tools = Join-Path $SdkRoot 'build-tools\35.0.0'
$repo = Split-Path $PSScriptRoot
$out = Join-Path $PSScriptRoot 'build'
$res = Join-Path $out 'res'
$classes = Join-Path $out 'classes'
$dex = Join-Path $out 'dex'
$generated = Join-Path $out 'generated'

function Invoke-BuildTool($executable) {
    & $executable @args
    if ($LASTEXITCODE -ne 0) { throw "$(Split-Path $executable -Leaf) exited with $LASTEXITCODE" }
}

New-Item -ItemType Directory -Force -Path @($classes, $dex, $generated, "$res\values", "$res\drawable-nodpi") | Out-Null
Copy-Item -LiteralPath (Join-Path $repo 'vatha-app-icon.png') -Destination "$res\drawable-nodpi\vatha_icon.png"
$config = if ($env:VATHA_SUPABASE_URL -and $env:VATHA_SUPABASE_KEY) {
    @{ url = $env:VATHA_SUPABASE_URL; key = $env:VATHA_SUPABASE_KEY }
} else {
    Get-Content -Raw -LiteralPath (Join-Path $repo 'supabase\project.json') | ConvertFrom-Json
}
if ($config.url -notmatch '^https://[a-z0-9-]+\.supabase\.co$' -or $config.key -notmatch '^sb_publishable_[a-zA-Z0-9_-]+$') {
    throw 'Configure the Supabase project URL and its publishable key.'
}
@"
<resources>
    <string name="supabase_url">$($config.url)</string>
    <string name="supabase_key">$($config.key)</string>
</resources>
"@ | Set-Content -LiteralPath "$res\values\config.xml" -Encoding utf8

Invoke-BuildTool "$tools\aapt2.exe" compile --dir $res -o "$out\resources.zip"
Invoke-BuildTool "$tools\aapt2.exe" link -I $platform --manifest "$PSScriptRoot\AndroidManifest.xml" --java $generated -o "$out\base.apk" "$out\resources.zip"
$sources = @(Get-ChildItem -Path "$PSScriptRoot\src", $generated -Filter '*.java' -Recurse | ForEach-Object FullName)
Invoke-BuildTool "$JavaHome\bin\javac.exe" -encoding UTF-8 --release 8 -classpath $platform -d $classes @sources
Invoke-BuildTool "$JavaHome\bin\jar.exe" cf "$out\classes.jar" -C $classes .
Invoke-BuildTool "$tools\d8.bat" --min-api 29 --lib $platform --output $dex "$out\classes.jar"
Invoke-BuildTool "$JavaHome\bin\jar.exe" uf "$out\base.apk" -C $dex classes.dex
Invoke-BuildTool "$tools\zipalign.exe" -f 4 "$out\base.apk" "$out\aligned.apk"

$keystore = Join-Path $ToolRoot 'vatha-recorder-pilot.p12'
$passwordFile = Join-Path $ToolRoot 'vatha-recorder-pilot-password.txt'
if (-not (Test-Path -LiteralPath $keystore)) {
    [Guid]::NewGuid().ToString('N') | Set-Content -NoNewline -LiteralPath $passwordFile -Encoding ascii
    Invoke-BuildTool "$JavaHome\bin\keytool.exe" -genkeypair -keystore $keystore '-storepass:file' $passwordFile -alias vatha-recorder -dname 'CN=Vatha Recorder Pilot' -keyalg RSA -keysize 2048 -validity 3650
}
$apk = Join-Path $out 'vatha-android-recorder.apk'
Invoke-BuildTool "$tools\apksigner.bat" sign --ks $keystore --ks-key-alias vatha-recorder --ks-pass "file:$passwordFile" --out $apk "$out\aligned.apk"
Invoke-BuildTool "$tools\apksigner.bat" verify --verbose $apk
if ($Publish) {
    $downloads = Join-Path $repo 'web\downloads'
    New-Item -ItemType Directory -Path $downloads -Force | Out-Null
    Copy-Item -LiteralPath $apk -Destination $downloads
}
Get-FileHash -LiteralPath $apk
