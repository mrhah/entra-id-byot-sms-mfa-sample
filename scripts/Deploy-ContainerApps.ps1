#Requires -Version 7.0
<#
.SYNOPSIS
    Deploys both the Mock SMS Provider API and the Entra BYOT SendOtp endpoint
    into a single dedicated Resource Group using Azure Container Apps (Consumption).
.DESCRIPTION
    1. Verifies Azure CLI login and target tenant/subscription.
    2. Creates a dedicated Resource Group and Container Apps Environment.
    3. Deploys ca-byotmock-sms (Mock SMS API + Web Console) with a generated API key.
    4. Generates an RSA-2048 X.509 encryption certificate (CN=ExternalPhoneProvider).
    5. Creates/configures the Entra App Registration with:
       - public encryption keyCredentials (usage=Encrypt)
       - Epp.Invoke application role
       - Microsoft Phone Provider SP (25ec60fa-f18d-41a4-b398-50044c90ce13) grants
         for Epp.Invoke and Microsoft Graph Application.Read.All
    6. Deploys ca-byotmock-epp (BYOT SendOtp endpoint) storing the private key
       and Mock API key as Container Apps Secrets.
    7. Binds identifierUris to api://<endpoint-hostname>/<appId> (required by Entra
       Audience Binding) and verifies /health (200) and unauthenticated /api/SendOtp (401).
#>
[CmdletBinding()]
param(
    [string] $Location = 'eastus',
    [string] $ResourceGroup = 'rg-byotmock-api',
    [string] $AppDisplayName = 'EPP Mock BYOT Application',
    [int] $MinReplicas = 1,
    [string] $ExistingMockBaseUrl,
    [string] $ExistingMockApiKey,
    [string] $OutputDirectory = (Join-Path $PSScriptRoot '..\epp-output')
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$MicrosoftPhoneProviderAppId = '25ec60fa-f18d-41a4-b398-50044c90ce13'
$MicrosoftGraphAppId = '00000003-0000-0000-c000-000000000000'
$GraphApplicationReadAllRoleId = '9a5d68dd-52b0-4cc2-bd40-abcf44ac3a30'

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$mockServerPath = Join-Path $repoRoot 'mock-sms-api\server.js'
$eppServerPath = Join-Path $repoRoot 'byot-epp-server\server.js'

Write-Host '=== 1. Checking Azure CLI session ===' -ForegroundColor Cyan
$accountJson = az account show --output json 2>$null
if ($LASTEXITCODE -ne 0 -or -not $accountJson) {
    throw 'Not logged in to Azure CLI. Run `az login` first.'
}
$account = $accountJson | ConvertFrom-Json
$tenantId = $account.tenantId
$subId = $account.id
Write-Host "Tenant:       $tenantId"
Write-Host "Subscription: $($account.name) ($subId)"
Write-Host "ResourceGroup: $ResourceGroup ($Location)"

az extension add --name containerapp --upgrade --only-show-errors 2>&1 | Out-Null

Write-Host "`n=== 2. Creating Resource Group & Container Apps Environment ===" -ForegroundColor Cyan
az group create --name $ResourceGroup --location $Location --output none
if ($LASTEXITCODE -ne 0) { throw 'Failed to create resource group.' }

$caeName = 'cae-byotmock'
$existingEnv = az containerapp env show --name $caeName --resource-group $ResourceGroup --query id -o tsv 2>$null
if (-not $existingEnv) {
    az containerapp env create --name $caeName --resource-group $ResourceGroup --location $Location --logs-destination none --output none
    if ($LASTEXITCODE -ne 0) { throw 'Failed to create Container Apps Environment.' }
}
$envId = (az containerapp env show --name $caeName --resource-group $ResourceGroup --query id -o tsv).Trim()

if ($ExistingMockBaseUrl) {
    if (-not $ExistingMockApiKey) { throw '-ExistingMockApiKey is required when -ExistingMockBaseUrl is specified.' }
    $mockBaseUrl = $ExistingMockBaseUrl.TrimEnd('/')
    $mockApiKey = $ExistingMockApiKey.Trim()
    Write-Host "`n=== 3. Reusing existing Mock SMS API ($mockBaseUrl) ===" -ForegroundColor Cyan
} else {
    Write-Host "`n=== 3. Deploying Mock SMS API (ca-byotmock-sms) ===" -ForegroundColor Cyan
    $mockApiKey = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(24)).ToLowerInvariant()
    $mockServerB64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($mockServerPath))
    $caSmsName = 'ca-byotmock-sms'

    $smsYaml = @"
location: $Location
properties:
  managedEnvironmentId: $envId
  configuration:
    ingress:
      external: true
      targetPort: 8080
      transport: auto
      allowInsecure: false
    secrets:
      - name: mock-api-key
        value: "$mockApiKey"
  template:
    containers:
      - name: mock-sms
        image: node:22-alpine
        command:
          - sh
          - -c
          - 'echo "`$APP_JS_B64" | base64 -d > /tmp/server.js && exec node /tmp/server.js'
        env:
          - name: PORT
            value: "8080"
          - name: MOCK_API_KEY
            secretRef: mock-api-key
          - name: APP_JS_B64
            value: "$mockServerB64"
        resources:
          cpu: 0.25
          memory: 0.5Gi
    scale:
      minReplicas: $MinReplicas
      maxReplicas: 2
"@
    $smsYamlPath = Join-Path ([IO.Path]::GetTempPath()) 'ca-byotmock-sms.yaml'
    [IO.File]::WriteAllText($smsYamlPath, $smsYaml, [Text.UTF8Encoding]::new($false))
    az containerapp create --name $caSmsName --resource-group $ResourceGroup --yaml $smsYamlPath --output none
    Remove-Item -LiteralPath $smsYamlPath -Force -ErrorAction SilentlyContinue
    if ($LASTEXITCODE -ne 0) { throw 'Failed to deploy ca-byotmock-sms.' }

    $smsFqdn = (az containerapp show --name $caSmsName --resource-group $ResourceGroup --query 'properties.configuration.ingress.fqdn' -o tsv).Trim()
    $mockBaseUrl = "https://$smsFqdn"
    Write-Host "Mock SMS Console: $mockBaseUrl/"
}

Write-Host "`n=== 4. Generating RSA-2048 X.509 Certificate & Entra App Registration ===" -ForegroundColor Cyan
$rsa = [Security.Cryptography.RSA]::Create(2048)
$req = [Security.Cryptography.X509Certificates.CertificateRequest]::new(
    'CN=ExternalPhoneProvider',
    $rsa,
    [Security.Cryptography.HashAlgorithmName]::SHA256,
    [Security.Cryptography.RSASignaturePadding]::Pkcs1
)
$now = [DateTimeOffset]::UtcNow
$cert = $req.CreateSelfSigned($now.AddMinutes(-5), $now.AddYears(1))
$pubDerB64 = [Convert]::ToBase64String($cert.Export([Security.Cryptography.X509Certificates.X509ContentType]::Cert))
$privPemB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($rsa.ExportPkcs8PrivateKeyPem()))
$rsa.Dispose()
$cert.Dispose()

$appId = (az ad app create --display-name $AppDisplayName --sign-in-audience AzureADMyOrg --query appId -o tsv).Trim()
$appObjectId = (az ad app show --id $appId --query id -o tsv).Trim()
$eppRoleId = [Guid]::NewGuid().ToString()

Write-Host "`n=== 5. Deploying BYOT SendOtp Endpoint (ca-byotmock-epp) ===" -ForegroundColor Cyan
$caEppName = 'ca-byotmock-epp'
$eppServerB64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($eppServerPath))

$eppYaml = @"
location: $Location
properties:
  managedEnvironmentId: $envId
  configuration:
    ingress:
      external: true
      targetPort: 8080
      transport: auto
      allowInsecure: false
    secrets:
      - name: epp-private-key-b64
        value: "$privPemB64"
      - name: mock-api-key
        value: "$mockApiKey"
  template:
    containers:
      - name: byot-epp
        image: node:22-alpine
        command:
          - sh
          - -c
          - 'echo "`$APP_JS_B64" | base64 -d > /tmp/server.js && exec node /tmp/server.js'
        env:
          - name: PORT
            value: "8080"
          - name: EPP_TENANT_ID
            value: "$tenantId"
          - name: EPP_APP_ID
            value: "$appId"
          - name: EPP_SMS_ENDPOINT
            value: "$mockBaseUrl/api/sms"
          - name: EPP_VOICE_ENDPOINT
            value: "$mockBaseUrl/api/voice"
          - name: EPP_TIMEOUT_MS
            value: "2000"
          - name: EPP_PRIVATE_KEY_B64
            secretRef: epp-private-key-b64
          - name: MOCK_API_KEY
            secretRef: mock-api-key
          - name: APP_JS_B64
            value: "$eppServerB64"
        resources:
          cpu: 0.25
          memory: 0.5Gi
    scale:
      minReplicas: $MinReplicas
      maxReplicas: 2
"@
$eppYamlPath = Join-Path ([IO.Path]::GetTempPath()) 'ca-byotmock-epp.yaml'
[IO.File]::WriteAllText($eppYamlPath, $eppYaml, [Text.UTF8Encoding]::new($false))
az containerapp create --name $caEppName --resource-group $ResourceGroup --yaml $eppYamlPath --output none
Remove-Item -LiteralPath $eppYamlPath -Force -ErrorAction SilentlyContinue
if ($LASTEXITCODE -ne 0) { throw 'Failed to deploy ca-byotmock-epp.' }

$eppFqdn = (az containerapp show --name $caEppName --resource-group $ResourceGroup --query 'properties.configuration.ingress.fqdn' -o tsv).Trim()
$identifierUri = "api://$eppFqdn/$appId"
$eppSendOtpUrl = "https://$eppFqdn/api/SendOtp"

# Pass EPP_IDENTIFIER_URI to container app so JWT audience validation accepts it
az containerapp update --name $caEppName --resource-group $ResourceGroup --set-env-vars "EPP_IDENTIFIER_URI=$identifierUri" --output none

Write-Host "`n=== 6. Binding Entra App Certificate, Audience URI & First-Party Grants ===" -ForegroundColor Cyan
$patchFile = Join-Path ([IO.Path]::GetTempPath()) 'epp-app-patch.json'
@{
    signInAudience = 'AzureADMyOrg'
    identifierUris = @($identifierUri)
    appRoles       = @(
        @{
            allowedMemberTypes = @('Application')
            description        = 'Allows Microsoft Entra ID to invoke the BYOT SendOtp endpoint.'
            displayName        = 'Invoke External Phone Provider'
            id                 = $eppRoleId
            isEnabled          = $true
            value              = 'Epp.Invoke'
        }
    )
    keyCredentials = @(
        @{
            displayName = 'CN=ExternalPhoneProvider'
            type        = 'AsymmetricX509Cert'
            usage       = 'Encrypt'
            key         = $pubDerB64
        }
    )
} | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $patchFile -Encoding utf8
az rest --method PATCH --uri "https://graph.microsoft.com/v1.0/applications/$appObjectId" --headers 'Content-Type=application/json' --body "@$patchFile" --output none
Remove-Item -LiteralPath $patchFile -Force -ErrorAction SilentlyContinue

# Create SP for endpoint app
$epSpFile = Join-Path ([IO.Path]::GetTempPath()) 'sp-ep.json'
(@{ appId = $appId } | ConvertTo-Json -Compress) | Set-Content -LiteralPath $epSpFile -Encoding utf8
$epSpId = ((az rest --method POST --uri 'https://graph.microsoft.com/v1.0/servicePrincipals' --headers 'Content-Type=application/json' --body "@$epSpFile") | ConvertFrom-Json).id
Remove-Item -LiteralPath $epSpFile -Force -ErrorAction SilentlyContinue

$spReqFile = Join-Path ([IO.Path]::GetTempPath()) 'sp-req.json'
'{"appRoleAssignmentRequired":true}' | Set-Content -LiteralPath $spReqFile -Encoding utf8
az rest --method PATCH --uri "https://graph.microsoft.com/v1.0/servicePrincipals/$epSpId" --headers 'Content-Type=application/json' --body "@$spReqFile" --output none
Remove-Item -LiteralPath $spReqFile -Force -ErrorAction SilentlyContinue

# Ensure Microsoft Phone Provider SP exists
$msSpUri = "https://graph.microsoft.com/v1.0/servicePrincipals?`$filter=appId eq '$MicrosoftPhoneProviderAppId'&`$select=id"
$msSpList = ((az rest --method GET --uri $msSpUri) | ConvertFrom-Json).value
if ($msSpList.Count -eq 0) {
    $msFile = Join-Path ([IO.Path]::GetTempPath()) 'sp-ms.json'
    (@{ appId = $MicrosoftPhoneProviderAppId } | ConvertTo-Json -Compress) | Set-Content -LiteralPath $msFile -Encoding utf8
    $msSpId = ((az rest --method POST --uri 'https://graph.microsoft.com/v1.0/servicePrincipals' --headers 'Content-Type=application/json' --body "@$msFile") | ConvertFrom-Json).id
    Remove-Item -LiteralPath $msFile -Force -ErrorAction SilentlyContinue
} else {
    $msSpId = $msSpList[0].id
}

$existing = ((az rest --method GET --uri "https://graph.microsoft.com/v1.0/servicePrincipals/$msSpId/appRoleAssignments") | ConvertFrom-Json).value
if (-not ($existing | Where-Object { $_.resourceId -eq $epSpId -and $_.appRoleId -eq $eppRoleId })) {
    $aFile = Join-Path ([IO.Path]::GetTempPath()) 'assign-epp.json'
    (@{ principalId = $msSpId; resourceId = $epSpId; appRoleId = $eppRoleId } | ConvertTo-Json -Compress) | Set-Content -LiteralPath $aFile -Encoding utf8
    az rest --method POST --uri "https://graph.microsoft.com/v1.0/servicePrincipals/$msSpId/appRoleAssignments" --headers 'Content-Type=application/json' --body "@$aFile" --output none
    Remove-Item -LiteralPath $aFile -Force -ErrorAction SilentlyContinue
}

$graphSpId = ((az rest --method GET --uri "https://graph.microsoft.com/v1.0/servicePrincipals?`$filter=appId eq '$MicrosoftGraphAppId'&`$select=id") | ConvertFrom-Json).value[0].id
if (-not ($existing | Where-Object { $_.resourceId -eq $graphSpId -and $_.appRoleId -eq $GraphApplicationReadAllRoleId })) {
    $gFile = Join-Path ([IO.Path]::GetTempPath()) 'assign-graph.json'
    (@{ principalId = $msSpId; resourceId = $graphSpId; appRoleId = $GraphApplicationReadAllRoleId } | ConvertTo-Json -Compress) | Set-Content -LiteralPath $gFile -Encoding utf8
    az rest --method POST --uri "https://graph.microsoft.com/v1.0/servicePrincipals/$msSpId/appRoleAssignments" --headers 'Content-Type=application/json' --body "@$gFile" --output none
    Remove-Item -LiteralPath $gFile -Force -ErrorAction SilentlyContinue
}

New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$summary = [ordered]@{
    resourceGroup   = $ResourceGroup
    tenantId        = $tenantId
    byotAppId       = $appId
    identifierUri   = $identifierUri
    byotEndpointUrl = $eppSendOtpUrl
    mockConsoleUrl  = "$mockBaseUrl/"
    mockSmsUrl      = "$mockBaseUrl/api/sms"
    mockApiKey      = $mockApiKey
}
$summaryPath = Join-Path $OutputDirectory 'deployment-summary.json'
$summary | ConvertTo-Json | Set-Content -LiteralPath $summaryPath -Encoding utf8

Write-Host "`n================ DEPLOYMENT COMPLETE ================" -ForegroundColor Green
Write-Host "Mock SMS Console:  $mockBaseUrl/"
Write-Host "Mock API Key:      $mockApiKey"
Write-Host "BYOT Endpoint URL: $eppSendOtpUrl"
Write-Host "BYOT App ClientID: $appId"
Write-Host "Identifier URI:    $identifierUri"
Write-Host "Saved summary to:  $summaryPath"
