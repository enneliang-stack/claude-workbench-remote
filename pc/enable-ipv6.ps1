# 开启 Windows 网卡的 IPv6，让 Tailscale 能在手机 5G 和电脑之间直连。
# 1) 给已连接的物理网卡启用 IPv6 协议绑定；
# 2) 如果网卡已有公网 IPv6 却没有 IPv6 默认路由（有的路由器只下发前缀/DNS、不下发默认网关），
#    按路由器 IPv4 网关的 MAC 找到它的链路本地 IPv6 地址，补一条持久默认路由，并验证能访问 IPv6 外网。
# 不做端口映射、不开防火墙，可随时在网卡属性里关回去。

$ErrorActionPreference = 'Stop'

function Test-Admin {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $p = New-Object Security.Principal.WindowsPrincipal($id)
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if (-not (Test-Admin)) {
    try {
        $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"")
        Start-Process powershell.exe -Verb RunAs -Wait -ArgumentList $argList
    } catch {
        Write-Host '需要管理员权限。请右键此脚本，选择“以管理员身份运行”。' -ForegroundColor Yellow
        Read-Host '按回车关闭'
    }
    exit
}

# 按 IPv4 默认网关的 MAC，在 IPv6 邻居表里找路由器的链路本地地址；找不到时按 EUI-64 推导并 ping 验证。
function Get-Ipv6Gateway([int]$ifIndex) {
    $gw4 = @(Get-NetRoute -AddressFamily IPv4 -InterfaceIndex $ifIndex -DestinationPrefix '0.0.0.0/0' -PolicyStore ActiveStore -ErrorAction SilentlyContinue |
        Sort-Object RouteMetric | Select-Object -First 1)
    if ($gw4.Count -eq 0 -or -not $gw4[0].NextHop -or $gw4[0].NextHop -eq '0.0.0.0') { return '' }
    $mac = ''
    $n4 = @(Get-NetNeighbor -InterfaceIndex $ifIndex -AddressFamily IPv4 -IPAddress $gw4[0].NextHop -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($n4.Count -gt 0) { $mac = [string]$n4[0].LinkLayerAddress }
    if (-not $mac -or $mac -eq '00-00-00-00-00-00') {
        $null = & ping.exe -n 1 -w 800 $gw4[0].NextHop 2>$null
        $n4 = @(Get-NetNeighbor -InterfaceIndex $ifIndex -AddressFamily IPv4 -IPAddress $gw4[0].NextHop -ErrorAction SilentlyContinue | Select-Object -First 1)
        if ($n4.Count -gt 0) { $mac = [string]$n4[0].LinkLayerAddress }
    }
    if (-not $mac -or $mac -eq '00-00-00-00-00-00') { return '' }
    $ll = @(Get-NetNeighbor -InterfaceIndex $ifIndex -AddressFamily IPv6 -ErrorAction SilentlyContinue |
        Where-Object { $_.LinkLayerAddress -eq $mac -and ([string]$_.IPAddress) -like 'fe80:*' -and $_.State -ne 'Unreachable' -and $_.State -ne 'Incomplete' } |
        Select-Object -First 1)
    if ($ll.Count -gt 0) { return [string]$ll[0].IPAddress }
    $p = @($mac -split '-')
    if ($p.Count -eq 6) {
        $b0 = ([Convert]::ToByte($p[0], 16) -bxor 2).ToString('x2')
        $tail = ($p[1] + $p[2] + 'fffe' + $p[3] + $p[4] + $p[5]).ToLower()
        if ($tail.Length -eq 14) {
            $cand = 'fe80::' + $b0 + $tail.Substring(0, 4) + ':' + $tail.Substring(4, 4) + ':' + $tail.Substring(8, 4) + ':' + $tail.Substring(12, 4)
            $null = & ping.exe -6 -n 1 -w 800 ($cand + '%' + $ifIndex) 2>$null
            if ($LASTEXITCODE -eq 0) { return $cand }
        }
    }
    return ''
}

function Test-Ipv6Internet {
    $null = & ping.exe -6 -n 1 -w 1200 2400:3200::1 2>$null
    if ($LASTEXITCODE -eq 0) { return $true }
    $null = & ping.exe -6 -n 1 -w 1200 2606:4700:4700::1111 2>$null
    return ($LASTEXITCODE -eq 0)
}

function Repair-Ipv6Route($adapter) {
    $gw = Get-Ipv6Gateway $adapter.ifIndex
    if (-not $gw) {
        Write-Host "  $($adapter.Name)：有公网 IPv6 但没有默认路由，找不到路由器 IPv6 地址（可重启路由器后再运行本脚本）。" -ForegroundColor Yellow
        return
    }
    $name = [string]$adapter.Name
    $null = & netsh.exe interface ipv6 add route prefix=::/0 "interface=$name" nexthop=$gw metric=0 store=persistent 2>&1
    Start-Sleep -Milliseconds 300
    if (Test-Ipv6Internet) {
        Write-Host "  $($adapter.Name)：已补上 IPv6 默认路由 → $gw（持久）" -ForegroundColor Green
        return
    }
    $null = & netsh.exe interface ipv6 delete route prefix=::/0 "interface=$name" nexthop=$gw 2>&1
    $null = & netsh.exe interface ipv6 delete route prefix=::/0 "interface=$name" nexthop=$gw store=persistent 2>&1
    Write-Host "  $($adapter.Name)：补路由后仍访问不了 IPv6 外网，已撤销（请重启路由器或检查路由器 IPv6 设置）。" -ForegroundColor Yellow
}

$adapters = @(Get-NetAdapter | Where-Object {
    $_.Status -eq 'Up' -and -not $_.Virtual -and
    $_.InterfaceDescription -notlike '*Tailscale*' -and
    $_.InterfaceDescription -notlike '*TAP*'
})
if ($adapters.Count -eq 0) {
    Write-Host '没有找到已连接的物理网卡。' -ForegroundColor Yellow
    Read-Host '按回车关闭'
    exit 1
}

foreach ($a in $adapters) {
    Write-Host "开启 IPv6：$($a.Name)  $($a.InterfaceDescription)"
    try {
        Enable-NetAdapterBinding -Name $a.Name -ComponentID ms_tcpip6 -ErrorAction Stop
    } catch {
        Write-Host "  $($a.Name) 开启失败：$($_.Exception.Message)" -ForegroundColor Yellow
    }
}

$ErrorActionPreference = 'SilentlyContinue'
Write-Host '等待路由器下发 IPv6 地址…'
Start-Sleep -Seconds 5

$globalAddrs = @()
$needRoute = @()
foreach ($a in $adapters) {
    $bound = Get-NetAdapterBinding -Name $a.Name -ComponentID ms_tcpip6
    if (-not ($bound -and $bound.Enabled)) { continue }
    $addrs = @(Get-NetIPAddress -AddressFamily IPv6 -InterfaceIndex $a.ifIndex -ErrorAction SilentlyContinue | Where-Object {
        $_.AddressState -eq 'Preferred' -and $_.IPAddress -match '^[23][0-9a-f]{3}:'
    })
    if ($addrs.Count -eq 0) { continue }
    $globalAddrs += $addrs
    $route = @(Get-NetRoute -AddressFamily IPv6 -InterfaceIndex $a.ifIndex -DestinationPrefix '::/0' -PolicyStore ActiveStore -ErrorAction SilentlyContinue |
        Where-Object { $_.NextHop -and $_.NextHop -ne '::' })
    if ($route.Count -eq 0) { $needRoute += $a }
}

Write-Host ''
if ($globalAddrs.Count -gt 0) {
    Write-Host '已拿到公网 IPv6：' -ForegroundColor Green
    $globalAddrs | Select-Object InterfaceAlias, IPAddress, PrefixLength | Format-Table -AutoSize
    if ($needRoute.Count -gt 0) {
        Write-Host '网卡有公网 IPv6 但没有 IPv6 默认路由（路由器只下发了前缀/DNS），尝试补上：' -ForegroundColor Yellow
        foreach ($a in $needRoute) { Repair-Ipv6Route $a }
    } else {
        Write-Host 'IPv6 默认路由正常。' -ForegroundColor Green
    }
    Write-Host '手机 5G 也有 IPv6 时，Tailscale 会优先直连；手机 App 的电脑端日志应显示「直连」。'
    $tsExe = $null
    $cmd = Get-Command tailscale -ErrorAction SilentlyContinue
    if ($cmd) { $tsExe = $cmd.Source }
    elseif (Test-Path (Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe')) { $tsExe = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe' }
    if ($tsExe) {
        Write-Host ''
        Write-Host 'Tailscale 检测：'
        & $tsExe netcheck 2>&1 | Select-String -Pattern 'UDP:|IPv4:|IPv6:' | ForEach-Object {
            Write-Host ('  ' + $_.Line.Trim())
        }
    }
} else {
    Write-Host '网卡 IPv6 已开启，但路由器没有下发公网 IPv6。' -ForegroundColor Yellow
    Write-Host '需要进路由器后台开启 IPv6 / IPv6 双栈（不同品牌路径不同），然后再运行一次本脚本。'
}

Write-Host ''
Read-Host '按回车关闭'
