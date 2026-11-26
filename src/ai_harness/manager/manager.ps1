#Requires -Version 7.3
param(
    [Parameter(Position = 0)]
    [ValidateSet('help', 'sync-env', 'doctor', 'start', 'stop', 'status', 'report', 'review')]
    [string] $Action = 'help',
    [Parameter(Position = 1)]
    [ValidatePattern('^R-[0-9]{8}-[0-9]{3}\z')]
    [string] $ReportId,
    [ValidatePattern('^D[0-9]{1,2}=(approve|reject|revise|pending)\z')]
    [string[]] $Decide,
    [ValidatePattern('^D[0-9]{1,2}=[\s\S]+\z')]
    [string[]] $CommentOn,
    [string] $Comment,
    [ValidatePattern('^[a-zA-Z0-9._-]+\z')]
    [string] $Distribution = 'Ubuntu-24.04',
    [ValidatePattern('^[a-z_][a-z0-9_-]*\z')]
    [string] $LinuxUser = 'root',
    [ValidatePattern('^/[^\r\n]*\z')]
    [string] $Node = '/usr/local/bin/node',
    [ValidatePattern('^/[^\r\n]*\z')]
    [string] $RuntimeRoot = '/opt/wealth-farm/agent_loop',
    [ValidatePattern('^/[^\r\n]*\z')]
    [string] $Config = '/etc/wealth-farm/manager.json',
    [string] $EnvFile,
    [ValidatePattern('^wealth-farm-manager(?:-[a-zA-Z0-9_-]+)?\.service\z')]
    [string] $Unit = 'wealth-farm-manager.service'
)

& (Join-Path $PSScriptRoot '../../../manager.ps1') @PSBoundParameters
exit $LASTEXITCODE