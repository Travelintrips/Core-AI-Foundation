# CST-DEV Owner OTP: local-first disposable native PostgreSQL 17 QA.
# All mutations are confined to a new disposable local cluster.
$ErrorActionPreference = 'Stop'
$qa = $PSScriptRoot
$repo = (Resolve-Path (Join-Path $qa '..\..\..\..\..')).Path
$security = Split-Path $qa -Parent
$pgBin = 'C:\Program Files\PostgreSQL\17\bin'
$init = Join-Path $pgBin 'initdb.exe'
$ctl = Join-Path $pgBin 'pg_ctl.exe'
$psql = Join-Path $pgBin 'psql.exe'
foreach ($exe in @($init, $ctl, $psql)) {
  if (-not (Test-Path $exe)) { throw "LOCAL_PG17_BINARY_MISSING: $exe" }
}
$tsx = Join-Path $repo 'artifacts\api-server\node_modules\.bin\tsx.cmd'
$vitest = Join-Path $repo 'artifacts\api-server\node_modules\.bin\vitest.cmd'
$bundleBinary = Join-Path $env:LOCALAPPDATA 'CST-DEV-QA-TOOLS\esbuild-win32-0.27.3\unpacked\package\esbuild.exe'
if (-not(Test-Path $tsx) -or -not(Test-Path $vitest) -or -not(Test-Path $bundleBinary)) { throw 'LOCAL_QA_DEPENDENCIES_MISSING' }
$bundleHash = (Get-FileHash $bundleBinary -Algorithm SHA256).Hash
if ($bundleHash -ne 'F0DD2091EAF58D11B96C64E0C4516F8ECF94486A28D2A8E7A968BD6770DB3FFE') { throw 'LOCAL_ESBUILD_BINARY_HASH_MISMATCH' }
$baseSha = 'c3551f497746fbba1bbfc3d3c8a27e78180240de'
$sha = (& git -C $repo rev-parse HEAD).Trim()
& git -C $repo merge-base --is-ancestor $baseSha HEAD
if ($LASTEXITCODE -ne 0) {
  throw "LOCAL_SOURCE_BASELINE_ANCESTRY_INVALID: $sha"
}
Write-Output "LOCAL_SOURCE_BASELINE_VERIFIED=$baseSha"
$listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
$listener.Start()
$port = $listener.LocalEndpoint.Port
$listener.Stop()
$token = 'cst-owner-otp-local-' + [guid]::NewGuid().ToString('N')
$runRoot = Join-Path $env:TEMP ('cst-owner-otp-native-pg17-' + [guid]::NewGuid().ToString('N'))
$data = Join-Path $runRoot 'data'
$log = Join-Path $runRoot 'postgres.log'
$passFile = Join-Path $runRoot 'initdb-password.txt'
New-Item -ItemType Directory -Path $runRoot -Force | Out-Null
$bytes = New-Object byte[] 36
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($bytes)
$rng.Dispose()
$password = [Convert]::ToBase64String($bytes)
[IO.File]::WriteAllText($passFile, $password)
& icacls.exe $passFile /inheritance:r /grant:r "$($env:USERNAME):(F)" | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'LOCAL_SECRET_FILE_ACL_FAILED' }
$started = $false
$passed = $false
# A psql -h argument does not immunize libpq against every inherited PG*
# setting (notably PGHOSTADDR). Neutralize all connection-target overrides
# before the first local SQL call. Restore prior process values in finally.
$pgEnvNames = @(
  'PGHOST','PGHOSTADDR','PGPORT','PGDATABASE','PGUSER','PGSERVICE',
  'PGSERVICEFILE','PGPASSFILE','PGOPTIONS','PGSSLMODE','PGSSLROOTCERT',
  'PGSSLCERT','PGSSLKEY','PGSSLPASSWORD','PGGSSENCMODE',
  'PGCHANNELBINDING','PGTARGETSESSIONATTRS','PGCONNECT_TIMEOUT',
  'PGREQUIREAUTH','PGPASSWORD'
)
# Capture every variable mutated by this harness, including initially absent values.
# Restoring only PG* is unsafe in a persistent interactive PowerShell session.
$qaEnvNames = @(
  'APP_ENV','ENGINEERING_OWNER_OTP_PROJECT','NODE_ENV',
  'CST_OWNER_OTP_SYNTHETIC_QA','CST_OWNER_OTP_SYNTHETIC_HTTP_QA',
  'CST_OWNER_OTP_LOCAL_BUNDLE','ESBUILD_BINARY_PATH',
  'CST_OWNER_OTP_NATIVE_PG17_QA','CST_OWNER_OTP_NATIVE_PG_PORT',
  'CST_OWNER_OTP_NATIVE_PG_TOKEN'
)
$managedEnvNames = $pgEnvNames + $qaEnvNames
$managedEnvOriginal = @{}
foreach ($name in $managedEnvNames) {
  $managedEnvOriginal[$name] = [Environment]::GetEnvironmentVariable($name,'Process')
}
$initialLocation = (Get-Location).Path
function Run-Sql([string]$name, [string]$filename, [string]$needle = '') {
  $out = & $psql -X -w -v ON_ERROR_STOP=1 -h 127.0.0.1 -p $port -U postgres -d postgres -f $filename 2>&1 | Out-String
  $code = $LASTEXITCODE
  if ($code -ne 0) {
    $tail = if ($out.Length -gt 2500) { $out.Substring($out.Length-2500) } else { $out }
    throw "LOCAL_SQL_FAIL($name exit=$code): $tail"
  }
  if ($needle -and -not $out.Contains($needle)) { throw "LOCAL_SQL_MARKER_MISSING: $name" }
  Write-Output "LOCAL_SQL_PASS:$name"
}
try {
  # Apply all temporary environment changes only inside the cleanup boundary.
  foreach ($name in $pgEnvNames) {
    [Environment]::SetEnvironmentVariable($name,$null,'Process')
  }
  $env:PGPASSWORD = $password
  $env:PGSSLMODE = 'disable'
  Write-Output 'LOCAL_LIBPQ_CONNECTION_ENV_CLEARED'
  $env:APP_ENV = 'development'
  $env:ENGINEERING_OWNER_OTP_PROJECT = 'xssrfshdrtdfupgqwfdw'
  $env:NODE_ENV = 'development'
  $env:CST_OWNER_OTP_SYNTHETIC_QA = 'true'
  $env:CST_OWNER_OTP_SYNTHETIC_HTTP_QA = 'true'
  $env:CST_OWNER_OTP_LOCAL_BUNDLE = 'true'
  $env:ESBUILD_BINARY_PATH = $bundleBinary
  $env:CST_OWNER_OTP_NATIVE_PG17_QA = 'true'
  $env:CST_OWNER_OTP_NATIVE_PG_PORT = [string]$port
  $env:CST_OWNER_OTP_NATIVE_PG_TOKEN = $token
  Set-Location $repo
  & node --test (Join-Path $qa 'role-login-scram-tls-readonly.test.mjs')
  if ($LASTEXITCODE -ne 0) { throw 'LOCAL_OFFLINE_SCRAM_TLS_GUARD_FAILED' }
  Write-Output 'LOCAL_OFFLINE_SECURITY_TESTS_14_14_PASS'
  Set-Location (Join-Path $repo 'artifacts\api-server')
  & $vitest run 'src/services/__tests__/engineeringOwnerOtpCore.test.ts' 'src/services/__tests__/engineeringOwnerOtpReceiptAuth.test.ts' 'src/services/__tests__/engineeringOwnerOtpStrictCookie.test.ts' 'src/services/__tests__/engineeringOwnerOtpOperationalFailures.test.ts' 'src/__tests__/engineeringOwnerOtpPoolIdleError.test.ts' 'src/__tests__/engineeringOwnerOtpStandaloneMountIsolation.test.ts' --maxWorkers=1
  if ($LASTEXITCODE -ne 0) { throw 'LOCAL_OTP_UNIT_VITEST_FAILED' }
  Write-Output 'LOCAL_OTP_UNIT_TESTS_60_60_PASS'
  Set-Location $repo
  & node (Join-Path $qa 'http-pg17-local-bundle.mjs')
  if ($LASTEXITCODE -ne 0) { throw 'LOCAL_HTTP_QA_BUNDLE_FAILED' }
  Write-Output "LOCAL_NATIVE_PG_VERSION=$((& $init --version).Trim())"
  $initOutput = & $init -D $data -U postgres -A scram-sha-256 --pwfile=$passFile --encoding=UTF8 --no-instructions 2>&1 | Out-String
  if ($LASTEXITCODE -ne 0) { throw "LOCAL_INITDB_FAILED: $initOutput" }
  Remove-Item $passFile -Force
  # Loopback-only: never bind to external interfaces or access existing PG service.
  @('host all postgres 127.0.0.1/32 trust','host all all 127.0.0.1/32 scram-sha-256','host all all ::1/128 reject','host all all 0.0.0.0/0 reject') |
    Set-Content -Path (Join-Path $data 'pg_hba.conf') -Encoding ASCII
  $opts = "-h 127.0.0.1 -p $port -c cluster_name=$token -c max_connections=12 -c shared_buffers=16MB -c fsync=off"
  # Detach pg_ctl stdout/stderr from the controlling process pipe. On Windows,
  # postgres otherwise inherits the host tool pipe and prevents completion.
  $ctlOut = Join-Path $runRoot 'pg_ctl-start.stdout.log'
  $ctlErr = Join-Path $runRoot 'pg_ctl-start.stderr.log'
  $ctlArgs = "-D `"$data`" -l `"$log`" -o `"$opts`" -t 20 -w start"
  $ctlProcess = Start-Process -FilePath $ctl -ArgumentList $ctlArgs -PassThru -WindowStyle Hidden -RedirectStandardOutput $ctlOut -RedirectStandardError $ctlErr
  if (-not $ctlProcess) { throw "LOCAL_PG_START_PROCESS_FAILED" }
  $ready = $false
  for ($i=0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 500; & $ctl -D $data status *> $null; if ($LASTEXITCODE -eq 0) { $ready = $true; break } }
  if (-not $ready) { throw "LOCAL_PG_START_FAILED; inspect local postgres.log and pg_ctl logs" }
  $started = $true
  # Verify the actual TCP peer, private random cluster marker and privileged
  # synthetic identity BEFORE running even the first fixture DDL statement.
  Add-Content -Path (Join-Path $runRoot 'trace.log') -Value 'BEFORE_PRE_SQL_PSQL'
  $probe = & $psql -X -w -t -A -v ON_ERROR_STOP=1 -h 127.0.0.1 -p $port -U postgres -d postgres -c "SELECT current_setting('cluster_name') || '|' || host(inet_server_addr()) || '|' || inet_server_port() || '|' || current_user || '|' || current_database();"
  Add-Content -Path (Join-Path $runRoot 'trace.log') -Value ('AFTER_PRE_SQL_PSQL_EXIT=' + $LASTEXITCODE)
  $expect = "$token|127.0.0.1|$port|postgres|postgres"
  $probeText = ($probe | Out-String).Trim()
  Write-Output ("LOCAL_NATIVE_PG17_PROBE=" + $probeText)
  Write-Output ("LOCAL_NATIVE_PG17_EXPECT=" + $expect)
  if ($LASTEXITCODE -ne 0 -or ($probe | Out-String).Trim() -ne $expect) {
    throw 'LOCAL_NATIVE_PG17_PRE_SQL_IDENTITY_BLOCKED'
  }
  Write-Output 'LOCAL_NATIVE_PG17_PRE_SQL_IDENTITY_PASS'
  Set-Location $repo
  Run-Sql 'FIXTURE' (Join-Path $qa 'fixture.sql')
  Run-Sql 'INITIAL_SCHEMA' (Join-Path $security 'engineering-owner-otp-dev.sql')
  Run-Sql 'BASELINE_RLS_RECEIPT_ROLLBACK' (Join-Path $qa 'regression.sql') 'CST_DEV_OWNER_OTP_PG17_SYNTHETIC_8_8_PASS'
  $alter = "ALTER ROLE engineering_owner_otp_dev_login LOGIN CONNECTION LIMIT 1 VALID UNTIL '2027-01-31 00:00:00+00' PASSWORD '$password';"
  $alterOut = $alter | & $psql -X -w -v ON_ERROR_STOP=1 -h 127.0.0.1 -p $port -U postgres -d postgres 2>&1 | Out-String
  if ($LASTEXITCODE -ne 0) { throw "LOCAL_SYNTHETIC_LOGIN_FAILED: $alterOut" }
  Run-Sql 'V2V3_PREFLIGHT' (Join-Path $qa 'live-v2v3-readonly-preflight.sql') 'STRUCTURAL_PREFLIGHT_PASS__AUTH_AND_RELEASE_PENDING'
  Run-Sql 'V2_MIGRATION' (Join-Path $security 'engineering-owner-otp-v2-dev-guard.sql')
  Run-Sql 'V2_TRANSITIONS' (Join-Path $qa 'v2-transition-regression.sql') 'CST_DEV_OWNER_OTP_V2_TRANSITIONS_PASS'
  Run-Sql 'V3_MIGRATION' (Join-Path $security 'engineering-owner-otp-v3-scoped-owner-read-dev.sql')
  Run-Sql 'V3_OWNER_RLS' (Join-Path $qa 'v3-scoped-owner-regression.sql') 'CST_DEV_OWNER_OTP_V3_SCOPED_OWNER_RLS_PASS'
  Write-Output 'LOCAL_PG17_SQL_GATE_PASS'
  & node (Join-Path $qa 'role-guard-negative-qa.mjs')
  if ($LASTEXITCODE -ne 0) { throw 'LOCAL_ROLE_GUARD_NEGATIVE_FAILED' }
  & node (Join-Path $qa 'v3-owner-guard-negative-qa.mjs')
  if ($LASTEXITCODE -ne 0) { throw 'LOCAL_V3_OWNER_GUARD_NEGATIVE_FAILED' }
  Write-Output 'LOCAL_PG17_SECURITY_NEGATIVE_GATE_PASS'
  & $tsx (Join-Path $qa 'core-pg17-e2e.mts')
  if ($LASTEXITCODE -ne 0) { throw 'LOCAL_CORE_PG17_E2E_FAILED' }
  Write-Output 'LOCAL_CORE_PG17_E2E_PASS'
  & node (Join-Path $repo 'artifacts\api-server\dist\engineering-owner-otp-http-pg17-local-qa.mjs')
  if ($LASTEXITCODE -ne 0) { throw 'LOCAL_HTTP_PG17_E2E_FAILED' }
  Write-Output 'LOCAL_HTTP_PG17_E2E_PASS'
  Write-Output 'LOCAL_PG17_FULL_SYNTHETIC_QA_PASS'
  $passed = $true
} finally {
  $stopVerified = $true
  if (Test-Path (Join-Path $data 'postmaster.pid')) {
    try {
      & $ctl -D $data -m fast -w -t 20 stop
      $stopVerified = ($LASTEXITCODE -eq 0) -and
        (-not (Test-Path (Join-Path $data 'postmaster.pid')))
    } catch { $stopVerified = $false }
    if ($stopVerified) { Write-Output 'LOCAL_NATIVE_PG17_STOPPED' }
    else { Write-Output 'LOCAL_NATIVE_PG17_STOP_FAILED_PRESERVING_EVIDENCE' }
  }
  foreach ($name in $managedEnvNames) {
    [Environment]::SetEnvironmentVariable($name,$managedEnvOriginal[$name],'Process')
  }
  Write-Output 'LOCAL_LIBPQ_CONNECTION_ENV_RESTORED'
  Write-Output 'LOCAL_ALL_QA_ENV_RESTORED'
  Set-Location $initialLocation
  if (Test-Path $passFile) { Remove-Item $passFile -Force }
  if ($passed -and $stopVerified) {
    Remove-Item $runRoot -Recurse -Force
    Write-Output 'LOCAL_TEST_CLUSTER_REMOVED'
  } else {
    Write-Output "LOCAL_FAILURE_EVIDENCE_DIR=$runRoot"
    if (-not $stopVerified) { throw 'LOCAL_TEST_CLUSTER_STOP_NOT_VERIFIED' }
  }
}
