[CmdletBinding()]
param([string]$PublicUrl)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$url = 'http://localhost:4001'
$secure = 'false'
if ($PSBoundParameters.ContainsKey('PublicUrl')) {
    $parsed = $null
    if ($PublicUrl -cnotmatch '^https://([A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?\.)*[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(:[1-9][0-9]{0,4})?\z' -or
        -not [Uri]::TryCreate($PublicUrl, [UriKind]::Absolute, [ref]$parsed)) {
        throw 'Use an HTTPS origin without a path, query, or credentials.'
    }
    $url = $PublicUrl
    $secure = 'true'
}

function Invoke-Docker {
    param([string[]]$Arguments)
    & docker @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Docker command failed ($LASTEXITCODE). Check Docker Engine and Compose v2." }
}

Push-Location -LiteralPath $root
try {
    $config = (Invoke-Docker @('compose', 'config', '--format', 'json')) -join "`n" | ConvertFrom-Json
    $project = $config.name
    $volumes = @($config.volumes.PSObject.Properties | ForEach-Object { $_.Value.name })
    if (-not $project -or -not $volumes.Count) { throw 'Cannot determine the BillKu Compose project and volumes.' }
    $activeVolumes = @(Invoke-Docker @('volume', 'ls', '--format', '{{.Name}}'))
    $activeContainers = @(Invoke-Docker @('ps', '--all', '--format', '{{.Names}}'))
    $envPath = Join-Path $root '.env'
    $hasEnv = Test-Path -LiteralPath $envPath -PathType Leaf
    foreach ($volume in $volumes) {
        if ($activeVolumes -ccontains $volume) {
            $owner = (Invoke-Docker @('volume', 'inspect', '--format', '{{json .Labels}}', $volume) | ConvertFrom-Json).'com.docker.compose.project'
            if (-not $hasEnv -or $owner -cne $project) {
                throw "Existing volume $volume. Restore the installation's .env and use its original Compose project."
            }
        }
    }
    foreach ($service in $config.services.PSObject.Properties) {
        $container = $service.Value.container_name
        if ($container -and $activeContainers -ccontains $container) {
            $labels = Invoke-Docker @('container', 'inspect', '--format', '{{json .Config.Labels}}', $container) | ConvertFrom-Json
            $dir = $labels.'com.docker.compose.project.working_dir'
            if (-not $hasEnv -or $labels.'com.docker.compose.project' -cne $project -or !$dir -or
                [IO.Path]::GetFullPath($dir) -ne [IO.Path]::GetFullPath($root)) {
                throw "Existing container $container. Run the installer in the original checkout with its .env."
            }
        }
    }

    if (!$hasEnv) {
        $temp = Join-Path $root ('.env.install.' + [Guid]::NewGuid().ToString('N'))
        [IO.File]::Open($temp, [IO.FileMode]::CreateNew).Dispose()
        try {
            $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
            & icacls.exe $temp '/inheritance:r' '/grant:r' ("*" + $sid + ':(F)') | Out-Null
            if ($LASTEXITCODE -ne 0) { throw 'Could not make the new .env private on this filesystem.' }
            $key = New-Object byte[] 32
            $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
            try { $rng.GetBytes($key) } finally { $rng.Dispose() }
            $secret = [BitConverter]::ToString($key).Replace('-', '').ToLowerInvariant()
            $contents = "JWT_SECRET=$secret`nFRONTEND_URL=$url`nBILLKU_BIND_ADDRESS=127.0.0.1`nCOOKIE_SECURE=$secure`n"
            [IO.File]::WriteAllBytes($temp, [Text.Encoding]::UTF8.GetBytes($contents))
            # File.Move with two arguments never replaces an existing destination.
            [IO.File]::Move($temp, $envPath)
        } finally {
            if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp }
        }
        Write-Host 'Created .env with a private signing key.'
    } else {
        Write-Host 'Using the existing .env. To change the public address, edit FRONTEND_URL there.'
    }
    $resolved = (Invoke-Docker @('compose', 'config', '--format', 'json')) -join "`n" | ConvertFrom-Json
    $signingKey = ([string]$resolved.services.api.environment.JWT_SECRET).Trim()
    if ($signingKey -cin @('', 'dev-secret-change-in-production', 'billku-super-secret-key-change-in-production', 'change-this-to-a-secure-random-string')) {
        throw 'JWT_SECRET is empty or contains an example value. Set a private signing key in .env before starting BillKu.'
    }
    Invoke-Docker @('compose', 'up', '--build', '--detach', '--wait')
    Write-Host 'BillKu is ready. Open the FRONTEND_URL configured in .env (local default: http://localhost:4001).'
} finally {
    Pop-Location
}
