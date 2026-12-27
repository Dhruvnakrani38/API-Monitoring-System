# Build the Windows-hosted dashboard, then run the complete stack inside Docker.
$ErrorActionPreference = 'Stop'
$previousBase = $env:VITE_API_BASE_URL
Push-Location (Join-Path $PSScriptRoot '..')
try {
    if (-not (Test-Path -LiteralPath '.env.pwlocal')) {
        node scripts/create-local-env.mjs
        if ($LASTEXITCODE) { throw 'Local configuration creation failed' }
    }
    node scripts/create-local-env.mjs --ensure-pgadmin
    if ($LASTEXITCODE) { throw 'Local pgAdmin setup failed' }
    if (-not (Test-Path -LiteralPath 'dashboard/node_modules/.bin/vite.cmd')) {
        npm.cmd --prefix dashboard ci
        if ($LASTEXITCODE) { throw 'Dashboard dependency installation failed' }
    }
    $env:VITE_API_BASE_URL = 'http://127.0.0.1:5000/api'
    npm.cmd --prefix dashboard run build
    if ($LASTEXITCODE) { throw 'Dashboard build failed' }
    $revision = git rev-parse HEAD
    if ($LASTEXITCODE) { throw 'A Git checkout is required' }
    $dirty = git status --porcelain -- server dashboard demo/code_architecture scripts Dockerfile.local Dockerfile.local.dockerignore compose.local.yml
    if ($dirty) {
        Write-Warning 'Local changes detected. The build will not claim a clean Git revision.'
        $revision = 'dirty'
    }
    docker build --build-arg "PW_REVISION=$revision" -t pw-local:current -f Dockerfile.local .
    if ($LASTEXITCODE) { throw 'Local container build failed' }
    docker compose --env-file .env.pwlocal -f compose.local.yml up -d --wait --wait-timeout 150
    if ($LASTEXITCODE) { throw 'Local startup failed' }
    docker compose --env-file .env.pwlocal -f compose.local.yml exec -T api node scripts/local-audit.mjs
    if ($LASTEXITCODE) { throw 'Check the enabled local destinations' }
    Write-Output 'Dashboard http://127.0.0.1:5173/  API http://127.0.0.1:5000/ready  Demo http://127.0.0.1:3002/api/demo/endpoint-1'
    Write-Output 'Use localadmin and PW_LOCAL_PASSWORD from .env.pwlocal'
} finally {
    $env:VITE_API_BASE_URL = $previousBase
    Pop-Location
}
