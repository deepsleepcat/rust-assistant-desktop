# 离线编译并渲染游戏内「功能管理面板」预览图（不依赖游戏与 Agent）。
# 用法：pwsh integration/agent/render-ui.ps1 [--tab voice|combat|display|squad] [--hud] [--scale 2] [--preview]
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$outDir = Join-Path $root 'out'
$classes = Join-Path $outDir 'ui-classes'
New-Item -ItemType Directory -Force $classes | Out-Null
$src = Join-Path $root 'src\rwagent\ui'
$files = @(Get-ChildItem $src -Filter *.java | ForEach-Object { $_.FullName })
$files += (Join-Path $root 'src\rwagent\SquadBridge.java')
$files += (Join-Path $root 'src\rwagent\VoiceQueueBridge.java')
& javac -encoding UTF-8 -d $classes @files
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$tab = 'voice'
$hud = $false
for ($i = 0; $i -lt $args.Count; $i++) {
    if ($args[$i] -eq '--tab' -and $i + 1 -lt $args.Count) { $tab = $args[$i + 1] }
    if ($args[$i] -eq '--hud') { $hud = $true }
}
$name = if ($hud) { 'squad-hud.png' } elseif ($tab -eq 'voice') { 'feature-panel.png' } else { "feature-panel-$tab.png" }
$png = Join-Path $outDir $name
$saira = Join-Path $root 'resources\fonts\Saira.ttf'
& java -cp $classes rwagent.ui.OfflineRender --out $png --saira $saira @args
exit $LASTEXITCODE
