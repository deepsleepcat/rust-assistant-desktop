# 编译 Agent（含 Endfield 功能管理面板）并打包到 public/agents/rw-agent17-voice.jar。
# 依赖：JDK 17、渲染引擎/headless-dlc 下的 game-lib.jar 与 libs。
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$workspace = (Resolve-Path (Join-Path $root '..\..\..')).Path
$repo = Join-Path $workspace 'ohmytx'
$engine = Join-Path $workspace '渲染引擎\headless-dlc\engine-headless\engine'
$cp = "$(Join-Path $engine 'game-lib.jar');$(Join-Path $engine 'libs\*')"
$out = Join-Path $root 'out\agent-classes'
if (Test-Path -LiteralPath $out) {
    $resolved = [System.IO.Path]::GetFullPath($out)
    $rootPath = [System.IO.Path]::GetPathRoot($resolved)
    if ([string]::IsNullOrWhiteSpace($resolved) -or $resolved -eq $rootPath) { throw 'invalid build output path' }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
New-Item -ItemType Directory -Force $out | Out-Null
$files = Get-ChildItem (Join-Path $root 'src') -Recurse -Filter *.java | ForEach-Object { $_.FullName }
# 游戏自带 JVM 为 JDK 13（class 版本 57），必须按 13 编译，不能用 17 的 class 版本。
# 优先用游戏自带 JDK 作为 --system，确保只引用 JDK 13 可用的 API。
$gameJvm = $env:RW_GAME_JVM
if (-not $gameJvm) { $gameJvm = 'w:\steam\steamapps\common\rusted warfare\jvm64' }
$javacArgs = @('-encoding', 'UTF-8', '-cp', $cp, '-d', $out, '--add-exports', 'java.base/jdk.internal.org.objectweb.asm=ALL-UNNAMED')
if (Test-Path (Join-Path $gameJvm 'lib\modules')) {
    $javacArgs = @('--system', $gameJvm, '-source', '13', '-target', '13') + $javacArgs
} else {
    $javacArgs = @('-source', '13', '-target', '13') + $javacArgs
}
& javac @javacArgs @files
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$fontsOut = Join-Path $out 'fonts'
New-Item -ItemType Directory -Force $fontsOut | Out-Null
Copy-Item (Join-Path $root 'resources\fonts\Saira.ttf') (Join-Path $fontsOut 'Saira.ttf') -Force
$jar = Join-Path $repo 'public\agents\rw-agent17-voice.jar'
& jar cfm $jar (Join-Path $root 'mf17.txt') -C $out .
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Output "已生成: $jar"
