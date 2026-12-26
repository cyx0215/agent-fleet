#requires -Version 7.0
# 仅在新建的本地裸仓库中验证引用事务，不接触项目分支或远端。
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
foreach ($key in 'GIT_DIR','GIT_WORK_TREE','GIT_COMMON_DIR','GIT_INDEX_FILE','GIT_OBJECT_DIRECTORY','GIT_ALTERNATE_OBJECT_DIRECTORIES','GIT_NAMESPACE') {
  if (Test-Path "Env:$key") { throw "检测到 Git 路径覆盖 $key，请在干净进程中运行" }
}
$local = Join-Path (Split-Path -Parent $PSScriptRoot) '.local'
[void][IO.Directory]::CreateDirectory($local)
if ((Get-Item -Force -LiteralPath $local).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '.local 不能是链接' }
$name = 'git-check-' + [guid]::NewGuid().ToString('N')
$repo = Join-Path $local $name
$gitOptions = @('-C', $repo, '-c', 'user.name=Fleet Fixture', '-c', 'user.email=fixture@invalid.example',
  '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=disabled-hooks', '-c', 'gc.auto=0')

function Invoke-FixtureGit {
  $result = & git @gitOptions @args
  if ($LASTEXITCODE -ne 0) { throw "测试仓库 Git 命令失败 $args" }
  return $result
}

function Test-ApprovalTransaction([string]$caseName, [string]$conflictRef, [string]$expected) {
  $commands = @("verify refs/heads/task $headId", "update refs/heads/main $candidate $baseId")
  # Windows 的文本管道可能追加 CR。Git 的事务命令只接受 LF。
  $info = [Diagnostics.ProcessStartInfo]::new((Get-Command git -CommandType Application | Select-Object -First 1).Source)
  foreach ($arg in $gitOptions + @('update-ref','--stdin')) { $info.ArgumentList.Add($arg) }
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  $info.RedirectStandardInput = $true
  $info.RedirectStandardError = $true
  $proc = [Diagnostics.Process]::Start($info)
  try {
    $proc.StandardInput.NewLine = [char]10
    foreach ($line in $commands) { $proc.StandardInput.WriteLine($line) }
    $proc.StandardInput.Close()
    $output = $proc.StandardError.ReadToEnd()
    $proc.WaitForExit()
    $expectedOld = if ($conflictRef -eq 'refs/heads/task') { $headId } else { $baseId }
    $ok = if ($conflictRef) { $proc.ExitCode -ne 0 -and $output.Contains($conflictRef) -and $output.Contains($expectedOld) } else { $proc.ExitCode -eq 0 }
  } finally { $proc.Dispose() }
  $actual = Invoke-FixtureGit rev-parse refs/heads/main
  if (!$ok -or $actual -ne $expected) { throw "$caseName 未通过 $output $actual" }
  Write-Output "通过  $caseName"
}

[void](New-Item -ItemType Directory -Path $repo)
try {
  Invoke-FixtureGit init --quiet --bare --initial-branch=main --template=
  $tree = Invoke-FixtureGit write-tree
  $baseId = Invoke-FixtureGit commit-tree $tree -m base
  $headId = Invoke-FixtureGit commit-tree $tree -p $baseId -m task
  $candidate = Invoke-FixtureGit commit-tree $tree -p $headId -m tested
  $later = Invoke-FixtureGit commit-tree $tree -p $headId -m later
  Invoke-FixtureGit update-ref refs/heads/main $baseId
  Invoke-FixtureGit update-ref refs/heads/task $later
  Test-ApprovalTransaction '源分支变化时拒绝' 'refs/heads/task' $baseId
  Invoke-FixtureGit update-ref refs/heads/task $headId
  Invoke-FixtureGit update-ref refs/heads/main $headId
  Invoke-FixtureGit merge-base --is-ancestor $headId $candidate
  Test-ApprovalTransaction '目标变化时即使能快进也拒绝' 'refs/heads/main' $headId
  Invoke-FixtureGit update-ref refs/heads/main $baseId
  Test-ApprovalTransaction '版本一致时落到精确候选提交' '' $candidate
  Test-ApprovalTransaction '重复提交不再次生效' 'refs/heads/main' $candidate
} finally {
  $item = Get-Item -LiteralPath $repo -Force
  if ($item.Parent.FullName -ne $local -or $item.Name -cne $name -or
      ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "保留异常路径 $repo" }
  Remove-Item -LiteralPath $item.FullName -Recurse -Force
}
