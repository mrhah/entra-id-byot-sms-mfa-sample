#Requires -Version 7.0
<#
.SYNOPSIS
    Creates a dedicated Entra ID test user and an isolated security group
    so BYOT SMS MFA can be scoped to that single test user only.
#>
[CmdletBinding()]
param(
    [string] $MailNickname = 'byot-sms-test',
    [string] $DisplayName = 'BYOT SMS Test User',
    [string] $GroupName = 'BYOT-SMS-Test-Users',
    [string] $OutputDirectory = (Join-Path $PSScriptRoot '..\epp-output')
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$org = (az rest --method GET --uri 'https://graph.microsoft.com/v1.0/organization?$select=verifiedDomains') | ConvertFrom-Json
$defaultDomain = ($org.value[0].verifiedDomains | Where-Object { $_.isDefault } | Select-Object -First 1).name
if (-not $defaultDomain) { throw 'Could not determine tenant default domain.' }

$upn = "$MailNickname@$defaultDomain"
$password = 'ByotTest!' + (-join ((48..57) + (65..90) + (97..122) | Get-Random -Count 8 | ForEach-Object { [char]$_ }))

$uUri = "https://graph.microsoft.com/v1.0/users?`$filter=userPrincipalName eq '$upn'&`$select=id,userPrincipalName"
$existingUser = ((az rest --method GET --uri $uUri) | ConvertFrom-Json).value
if ($existingUser.Count -gt 0) {
    $userId = $existingUser[0].id
    Write-Host "Reusing existing user: $upn ($userId)"
} else {
    $uFile = Join-Path ([IO.Path]::GetTempPath()) 'byot-user.json'
    @{
        accountEnabled    = $true
        displayName       = $DisplayName
        mailNickname      = $MailNickname
        userPrincipalName = $upn
        passwordProfile   = @{
            forceChangePasswordNextSignIn = $false
            password                      = $password
        }
    } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $uFile -Encoding utf8
    $userId = ((az rest --method POST --uri 'https://graph.microsoft.com/v1.0/users' --headers 'Content-Type=application/json' --body "@$uFile") | ConvertFrom-Json).id
    Remove-Item -LiteralPath $uFile -Force -ErrorAction SilentlyContinue
    Write-Host "Created user: $upn ($userId)"
}

$gUri = "https://graph.microsoft.com/v1.0/groups?`$filter=displayName eq '$GroupName'&`$select=id,displayName"
$existingGroup = ((az rest --method GET --uri $gUri) | ConvertFrom-Json).value
if ($existingGroup.Count -gt 0) {
    $groupId = $existingGroup[0].id
    Write-Host "Reusing existing group: $GroupName ($groupId)"
} else {
    $gFile = Join-Path ([IO.Path]::GetTempPath()) 'byot-group.json'
    @{
        displayName     = $GroupName
        mailEnabled     = $false
        mailNickname    = ($GroupName.ToLowerInvariant() -replace '[^a-z0-9-]', '')
        securityEnabled = $true
        description     = 'Dedicated scope for BYOT SMS MFA testing'
    } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $gFile -Encoding utf8
    $groupId = ((az rest --method POST --uri 'https://graph.microsoft.com/v1.0/groups' --headers 'Content-Type=application/json' --body "@$gFile") | ConvertFrom-Json).id
    Remove-Item -LiteralPath $gFile -Force -ErrorAction SilentlyContinue
    Write-Host "Created group: $GroupName ($groupId)"
}

$members = ((az rest --method GET --uri "https://graph.microsoft.com/v1.0/groups/$groupId/members?`$select=id") | ConvertFrom-Json).value
if (-not ($members | Where-Object { $_.id -eq $userId })) {
    $mFile = Join-Path ([IO.Path]::GetTempPath()) 'byot-member.json'
    @{ '@odata.id' = "https://graph.microsoft.com/v1.0/directoryObjects/$userId" } | ConvertTo-Json -Compress | Set-Content -LiteralPath $mFile -Encoding utf8
    az rest --method POST --uri "https://graph.microsoft.com/v1.0/groups/$groupId/members/`$ref" --headers 'Content-Type=application/json' --body "@$mFile" --output none
    Remove-Item -LiteralPath $mFile -Force -ErrorAction SilentlyContinue
    Write-Host "Added $upn to group $GroupName."
}

New-Item -ItemType Directory -Path $OutputDirectory -Force | Out-Null
$result = [ordered]@{
    userPrincipalName = $upn
    userId            = $userId
    password          = $password
    groupName         = $GroupName
    groupId           = $groupId
}
$outPath = Join-Path $OutputDirectory 'test-user.json'
$result | ConvertTo-Json | Set-Content -LiteralPath $outPath -Encoding utf8
Write-Host "Saved test user details to: $outPath"
$result | ConvertTo-Json
