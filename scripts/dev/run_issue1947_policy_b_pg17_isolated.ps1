# CST-DEV Issue1947: disposable Windows PostgreSQL17 QA on DELL ONLY.
# No active PG service, Supabase, VPS, OTP email, main or PROD.
$ErrorActionPreference='Stop'
$bin='C:\Program Files\PostgreSQL\17\bin'
foreach($exe in @('initdb.exe','pg_ctl.exe','psql.exe')) {
  if(!(Test-Path -LiteralPath (Join-Path $bin $exe))){throw 'PG17_BINARIES_MISSING'}
}
$root=Split-Path (Split-Path (Split-Path $PSCommandPath -Parent) -Parent) -Parent
$schema=Join-Path $root 'scripts\dev\issue1947_policy_b_disposable_pg17.sql'
$test=Join-Path $root 'scripts\dev\test_issue1947_policy_b_pg17_concurrency.mjs'
$httpPg=Join-Path $root 'scripts\dev\test_issue1947_policy_b_http_pg17_e2e.mjs'
if(!(Test-Path -LiteralPath $schema) -or !(Test-Path -LiteralPath $test) -or
   !(Test-Path -LiteralPath $httpPg)){
  throw 'ISOLATED_QA_INPUT_MISSING'
}
$temp=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$cluster=Join-Path $temp ('cst-policy-b-1947-disposable-'+[Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $cluster|Out-Null
$socket=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
$socket.Start()
$port=([Net.IPEndPoint]$socket.LocalEndpoint).Port
$socket.Stop()
$envKeys=@('PGHOST','PGPORT','PGUSER','PGDATABASE','PGPASSWORD',
 'CST_POLICY_B_QA_PSQL','CST_POLICY_B_QA_PORT','CST_POLICY_B_QA_DISPOSABLE',
 'CST_POLICY_B_QA_DATA_DIR')
$old=@{}
foreach($k in $envKeys){$old[$k]=[Environment]::GetEnvironmentVariable($k,'Process')}
$cleaned=$false
try{
  # Synthetic only; this local QA cluster listens solely on loopback.
  # initdb requires an EMPTY data directory: never redirect its log INTO
  # that directory before it initializes the cluster.
  $prior=$ErrorActionPreference
  $ErrorActionPreference='Continue'
  $initOutput=& (Join-Path $bin 'initdb.exe') -D $cluster -U policy_b_test_owner -A trust --no-instructions --no-sync 2>&1
  $initExit=$LASTEXITCODE
  $ErrorActionPreference=$prior
  if($initExit -ne 0){
    $initOutput|Select-Object -Last 8|Out-String|Write-Output
    throw 'ISOLATED_INITDB_FAILED'
  }
  $pgLog=Join-Path $cluster 'postgres-qa.log'
  $opts="-h 127.0.0.1 -p $port -c listen_addresses=127.0.0.1 -c fsync=off"
  # -l explicitly redirects server output into a private file.
  # Never pipe pg_ctl startup into Out-Null; inherited stdout blocks Windows.
  & (Join-Path $bin 'pg_ctl.exe') -D $cluster -l $pgLog -o $opts -w -t 25 start
  if($LASTEXITCODE -ne 0){throw 'ISOLATED_PGCTL_START_FAILED'}
  $pidFile=Join-Path $cluster 'postmaster.pid'
  if(!(Test-Path -LiteralPath $pidFile)){throw 'ISOLATED_PG_PID_MISSING'}
  $pidLines=@(Get-Content -LiteralPath $pidFile -TotalCount 6)
  if($pidLines[3] -ne [string]$port -or $pidLines[5] -ne '127.0.0.1'){
    throw 'ISOLATED_DB_ENDPOINT_CHANGED'
  }
  Write-Output 'PG17_ISOLATED_LOCALHOST_START=PASS'
  $env:PGHOST='127.0.0.1'
  $env:PGPORT=[string]$port
  $env:PGUSER='policy_b_test_owner'
  $env:PGDATABASE='postgres'
  Remove-Item Env:PGPASSWORD -ErrorAction SilentlyContinue
  $env:CST_POLICY_B_QA_PSQL=Join-Path $bin 'psql.exe'
  $env:CST_POLICY_B_QA_PORT=[string]$port
  $env:CST_POLICY_B_QA_DISPOSABLE='1'
  $env:CST_POLICY_B_QA_DATA_DIR=$cluster
  $sqlErr=Join-Path $cluster 'psql-setup-errors.log'
  $prior=$ErrorActionPreference
  $ErrorActionPreference='Continue'
  $output=& (Join-Path $bin 'psql.exe') -X -q -v ON_ERROR_STOP=1 -f $schema 2> $sqlErr
  $code=$LASTEXITCODE
  $ErrorActionPreference=$prior
  if($code -ne 0){
    Get-Content -LiteralPath $sqlErr -Tail 14 -ErrorAction SilentlyContinue|Write-Output
    throw 'ISOLATED_PG17_SCHEMA_FAILED'
  }
  Write-Output 'PG17_ISOLATED_POLICY_B_SCHEMA_AND_RLS=PASS'
  & node $test
  if($LASTEXITCODE -ne 0){throw 'ISOLATED_PG17_REAL_SQL_QA_FAILED'}
  Write-Output 'PG17_DISPOSABLE_TESTS=PASS_NO_DEV_DB'
  # True end-to-end localhost HTTP -> consent core -> separate psql
  # transactions -> DB-time durable receipt -> authenticated readback.
  & node --experimental-strip-types $httpPg
  if($LASTEXITCODE -ne 0){throw 'ISOLATED_HTTP_PG17_E2E_FAILED'}
  Write-Output 'PG17_HTTP_CONSENT_FULL_ISOLATED_E2E=PASS'
} finally {
  foreach($k in $old.Keys){
    [Environment]::SetEnvironmentVariable($k,$old[$k],'Process')
  }
  if(Test-Path -LiteralPath (Join-Path $cluster 'postmaster.pid')){
    $oldPref=$ErrorActionPreference
    $ErrorActionPreference='Continue'
    & (Join-Path $bin 'pg_ctl.exe') -D $cluster -m immediate -w -t 20 stop
    $stopCode=$LASTEXITCODE
    $ErrorActionPreference=$oldPref
    if($stopCode -ne 0){throw 'ISOLATED_CLUSTER_STOP_FAILED_DO_NOT_DELETE'}
  }
  # Wait for Windows handles to close before removing disposable files.
  $gone=$false
  for($attempt=0;$attempt -lt 15;$attempt++){
    $pidStill=Test-Path -LiteralPath (Join-Path $cluster 'postmaster.pid')
    $listening=@(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
    if(!$pidStill -and $listening.Count -eq 0){$gone=$true;break}
    Start-Sleep -Milliseconds 350
  }
  if(!$gone){throw 'ISOLATED_POSTGRES_STILL_ALIVE_DO_NOT_DELETE'}
  $parent=[IO.Path]::GetFullPath((Split-Path $cluster -Parent)).TrimEnd('\')
  if($parent -ne $temp -or !(Split-Path $cluster -Leaf).StartsWith('cst-policy-b-1947-disposable-')){
    throw 'QA_CLEANUP_ROOT_GUARD_FAILED'
  }
  for($attempt=0;$attempt -lt 12;$attempt++){
    try{
      if(Test-Path -LiteralPath $cluster){Remove-Item -LiteralPath $cluster -Recurse -Force -ErrorAction Stop}
      if(!(Test-Path -LiteralPath $cluster)){$cleaned=$true;break}
    }catch{}
    Start-Sleep -Milliseconds 350
  }
  if(!$cleaned){throw 'ISOLATED_QA_CLUSTER_CLEANUP_FAILED'}
  Write-Output 'PG17_ISOLATED_CLUSTER_STOPPED_AND_DELETED=PASS'
}
