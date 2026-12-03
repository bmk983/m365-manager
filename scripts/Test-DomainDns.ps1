<#
.SYNOPSIS
    Prüft eine Liste von Domains auf A-Records und HTTP-Weiterleitungen,
    mit -All zusätzlich alle gängigen DNS-Einträge.

.DESCRIPTION
    Liest eine Textdatei (eine Domain pro Zeile, # = Kommentar) ein und prüft je Domain:
      - A-Records (IPv4), inkl. Auflösung über CNAME
      - HTTP/HTTPS-Weiterleitung (301/302/307/308) inkl. Weiterleitungskette und Ziel

    Mit -All zusätzlich:
      AAAA, CNAME, MX, NS, SOA, TXT, SPF, DMARC, CAA, www-Eintrag,
      sowie M365-relevante Einträge (Autodiscover, DKIM selector1/selector2).

    Unter Windows wird Resolve-DnsName verwendet. Ist das nicht verfügbar
    (z. B. PowerShell 7 unter Linux/macOS), wird automatisch DNS-over-HTTPS genutzt.

.PARAMETER Path
    Textdatei mit den Domains.

.PARAMETER All
    Alle DNS-Einstellungen prüfen und ausführlich auswerten.

.PARAMETER DnsServer
    Optionaler DNS-Server (nur bei Resolve-DnsName), z. B. 1.1.1.1.

.PARAMETER ExportCsv
    Optionaler Pfad für einen CSV-Export der Ergebnisse.

.PARAMETER SkipHttp
    Keine HTTP-Weiterleitungsprüfung (nur DNS).

.PARAMETER PassThru
    Gibt die Ergebnisobjekte zusätzlich in die Pipeline aus (z. B. | Out-GridView).

.EXAMPLE
    .\Test-DomainDns.ps1 -Path .\domains.txt

.EXAMPLE
    .\Test-DomainDns.ps1 -Path .\domains.txt -All -ExportCsv .\ergebnis.csv
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory, Position = 0)]
    [string]$Path,

    [switch]$All,

    [string]$DnsServer,

    [string]$ExportCsv,

    [switch]$SkipHttp,

    [switch]$PassThru,

    [int]$TimeoutSec = 8
)

$ErrorActionPreference = 'Stop'

#region Hilfsfunktionen ---------------------------------------------------------

$script:UseNativeDns = [bool](Get-Command Resolve-DnsName -ErrorAction SilentlyContinue)
$script:DohTypes = @{ A = 1; NS = 2; CNAME = 5; SOA = 6; MX = 15; TXT = 16; AAAA = 28; CAA = 257 }

function Get-Dns {
    <# Liefert eine Liste von Strings für Name + Typ. Leere Liste = kein Eintrag. #>
    param([string]$Name, [string]$Type)

    if ($script:UseNativeDns) {
        $params = @{ Name = $Name; Type = $Type; DnsOnly = $true; QuickTimeout = $true; ErrorAction = 'Stop' }
        if ($DnsServer) { $params.Server = $DnsServer }
        try { $res = Resolve-DnsName @params } catch { return @() }

        # Nur Antworten zum angefragten Typ (Resolve-DnsName liefert sonst auch CNAME-Kette/SOA mit)
        $res = $res | Where-Object { $_.Section -eq 'Answer' -and $_.Type -eq $Type }
        switch ($Type) {
            'A'     { return @($res.IPAddress) }
            'AAAA'  { return @($res.IPAddress) }
            'CNAME' { return @($res.NameHost) }
            'NS'    { return @($res.NameHost) }
            'MX'    { return @($res | Sort-Object Preference | ForEach-Object { "$($_.Preference) $($_.NameExchange)" }) }
            'TXT'   { return @($res | ForEach-Object { $_.Strings -join '' }) }
            'SOA'   { return @($res | ForEach-Object { "$($_.PrimaryServer) $($_.NameAdministrator) Serial=$($_.SerialNumber)" }) }
            'CAA'   { return @($res | ForEach-Object { "$($_.Flags) $($_.Tag) $($_.Value)" }) }
        }
        return @()
    }

    # Fallback: DNS-over-HTTPS (Google)
    try {
        $uri = "https://dns.google/resolve?name=$([uri]::EscapeDataString($Name))&type=$Type"
        $r = Invoke-RestMethod -Uri $uri -TimeoutSec $TimeoutSec
    } catch { return @() }
    if ($r.Status -ne 0 -or -not $r.Answer) { return @() }

    $answers = $r.Answer | Where-Object { $_.type -eq $script:DohTypes[$Type] }
    $out = foreach ($a in $answers) {
        $d = [string]$a.data
        switch ($Type) {
            'TXT'   { ($d -replace '"\s*"', '') -replace '^"|"$', '' }
            'SOA'   { $p = $d -split '\s+'; "$($p[0].TrimEnd('.')) $($p[1].TrimEnd('.')) Serial=$($p[2])" }
            'MX'    { $d.TrimEnd('.') }
            default { $d.TrimEnd('.') }
        }
    }
    if ($Type -eq 'MX') { $out = $out | Sort-Object { [int]($_ -split ' ')[0] } }
    return @($out)
}

function Get-HttpRedirect {
    <# Folgt der Weiterleitungskette (max. 6 Hops) ohne Auto-Redirect. #>
    param([string]$Url)

    $chain = [System.Collections.Generic.List[string]]::new()
    $current = $Url
    $status = $null

    for ($i = 0; $i -lt 6; $i++) {
        try {
            $req = [System.Net.HttpWebRequest]::Create($current)
            $req.AllowAutoRedirect = $false
            $req.Method = 'GET'
            $req.Timeout = $TimeoutSec * 1000
            $req.UserAgent = 'Mozilla/5.0 (DomainCheck)'
            try { $resp = $req.GetResponse() }
            catch [System.Net.WebException] {
                $resp = $_.Exception.Response
                if (-not $resp) { throw }
            }
            $status = [int]$resp.StatusCode
            $location = $resp.Headers['Location']
            $resp.Close()
        } catch {
            $msg = $_.Exception.InnerException.Message
            if (-not $msg) { $msg = $_.Exception.Message }
            return [pscustomobject]@{ Status = 'Fehler'; Chain = $chain; Final = $null; Error = ($msg -replace '\s+', ' ') }
        }

        if ($status -in 301, 302, 303, 307, 308 -and $location) {
            $next = [uri]::new([uri]$current, $location).AbsoluteUri
            $chain.Add("$status -> $next")
            $current = $next
            continue
        }
        break
    }
    [pscustomobject]@{ Status = $status; Chain = $chain; Final = $current; Error = $null }
}

function Write-Row {
    param([string]$Label, $Values, [string]$Color = 'Gray', [string]$Empty = '-')
    $vals = @($Values | Where-Object { $_ })
    if (-not $vals) { $vals = @($Empty); $Color = 'DarkGray' }
    $first = $true
    foreach ($v in $vals) {
        $l = if ($first) { $Label } else { '' }
        Write-Host ('  {0,-12} ' -f $l) -NoNewline -ForegroundColor DarkCyan
        Write-Host $v -ForegroundColor $Color
        $first = $false
    }
}

#endregion

#region Domains einlesen -------------------------------------------------------

if (-not (Test-Path $Path)) { throw "Datei nicht gefunden: $Path" }

$domains = Get-Content $Path |
    ForEach-Object { ($_ -replace '#.*$', '').Trim() } |
    Where-Object { $_ } |
    ForEach-Object { ($_ -replace '^[a-z]+://', '' -replace '/.*$', '').TrimEnd('.').ToLower() } |
    Select-Object -Unique

if (-not $domains) { throw "Keine Domains in $Path gefunden." }

$mode = if ($script:UseNativeDns) { 'Resolve-DnsName' + $(if ($DnsServer) { " @ $DnsServer" }) } else { 'DNS-over-HTTPS (dns.google)' }
Write-Host ''
Write-Host "Domain-Check: $($domains.Count) Domain(s) | Modus: $(if ($All) { 'ALL' } else { 'A + Weiterleitung' }) | DNS: $mode" -ForegroundColor Cyan
Write-Host ('=' * 90) -ForegroundColor DarkGray

#endregion

#region Prüfung ----------------------------------------------------------------

$results = [System.Collections.Generic.List[object]]::new()
$n = 0

foreach ($d in $domains) {
    $n++
    Write-Progress -Activity 'Domain-Check' -Status $d -PercentComplete ($n / $domains.Count * 100)

    $a     = Get-Dns $d 'A'
    $cname = Get-Dns $d 'CNAME'
    $ns    = Get-Dns $d 'NS'

    $redirect = $null
    if (-not $SkipHttp -and ($a -or $cname)) {
        $http  = Get-HttpRedirect "http://$d/"
        $https = Get-HttpRedirect "https://$d/"
        $redirect = [pscustomobject]@{ Http = $http; Https = $https }
    }

    # Status bestimmen
    $exists = [bool]($a -or $cname -or $ns)
    $redirTarget = $null
    if ($redirect) {
        foreach ($r in $redirect.Https, $redirect.Http) {
            if ($r.Chain.Count -gt 0) {
                $finalHost = ([uri]$r.Final).Host
                # reine http->https / www-Weiterleitung auf sich selbst gilt nicht als "Fremd-Weiterleitung"
                if ($finalHost -notin $d, "www.$d") { $redirTarget = $r.Final; break }
            }
        }
    }

    $status = if (-not $exists) { 'NXDOMAIN / nicht vorhanden' }
              elseif ($redirTarget) { 'Weiterleitung' }
              elseif ($a -or $cname) { 'Aktiv (A-Record)' }
              else { 'Kein A-Record' }

    $obj = [ordered]@{
        Domain      = $d
        Status      = $status
        A           = $a -join ', '
        CNAME       = $cname -join ', '
        RedirectTo  = $redirTarget
        HttpStatus  = if ($redirect) { $redirect.Http.Status } else { $null }
        HttpsStatus = if ($redirect) { $redirect.Https.Status } else { $null }
        HttpChain   = if ($redirect) { $redirect.Http.Chain -join ' | ' } else { $null }
        HttpsChain  = if ($redirect) { $redirect.Https.Chain -join ' | ' } else { $null }
        NS          = $ns -join ', '
    }

    if ($All) {
        $txt   = Get-Dns $d 'TXT'
        $obj.AAAA        = (Get-Dns $d 'AAAA') -join ', '
        $obj.MX          = (Get-Dns $d 'MX') -join ', '
        $obj.SOA         = (Get-Dns $d 'SOA') -join ', '
        $obj.SPF         = ($txt | Where-Object { $_ -like 'v=spf1*' }) -join ' || '
        $obj.TXT         = ($txt | Where-Object { $_ -notlike 'v=spf1*' }) -join ' || '
        $obj.DMARC       = ((Get-Dns "_dmarc.$d" 'TXT') | Where-Object { $_ -like 'v=DMARC1*' }) -join ' || '
        $obj.CAA         = (Get-Dns $d 'CAA') -join ', '
        $wwwC            = Get-Dns "www.$d" 'CNAME'
        $obj.WWW         = if ($wwwC) { "CNAME $($wwwC -join ', ')" } else { (Get-Dns "www.$d" 'A') -join ', ' }
        $obj.Autodiscover = ((Get-Dns "autodiscover.$d" 'CNAME') + (Get-Dns "autodiscover.$d" 'A')) -join ', '
        $obj.DKIM1       = (Get-Dns "selector1._domainkey.$d" 'CNAME') -join ', '
        $obj.DKIM2       = (Get-Dns "selector2._domainkey.$d" 'CNAME') -join ', '
        $obj.M365Mail    = [bool]($obj.MX -match 'mail\.protection\.outlook\.com')
    }

    $o = [pscustomobject]$obj
    $results.Add($o)

    #--- Ausgabe je Domain ---
    $color = switch -Wildcard ($status) { 'Aktiv*' { 'Green' } 'Weiterleitung' { 'Yellow' } 'NXDOMAIN*' { 'Red' } default { 'DarkYellow' } }
    Write-Host ''
    Write-Host "■ $d" -ForegroundColor White -NoNewline
    Write-Host "  [$status]" -ForegroundColor $color

    if ($cname) { Write-Row 'CNAME' $cname 'Cyan' }
    Write-Row 'A' $a 'Green' '(kein A-Record)'

    if ($redirect) {
        foreach ($p in @(@{ L = 'HTTP'; R = $redirect.Http }, @{ L = 'HTTPS'; R = $redirect.Https })) {
            $r = $p.R
            if ($r.Error) { Write-Row $p.L "nicht erreichbar ($($r.Error))" 'DarkGray' }
            elseif ($r.Chain.Count) { Write-Row $p.L ($r.Chain | ForEach-Object { "↪ $_" }) 'Yellow' }
            else { Write-Row $p.L "$($r.Status) (keine Weiterleitung)" 'Gray' }
        }
        if ($redirTarget) { Write-Row 'ZIEL' $redirTarget 'Yellow' }
    }

    if ($All) {
        Write-Row 'AAAA'  ($o.AAAA -split ', ')
        Write-Row 'NS'    $ns
        Write-Row 'SOA'   $o.SOA
        Write-Row 'WWW'   $o.WWW
        Write-Row 'MX'    ($o.MX -split ', ') $(if ($o.M365Mail) { 'Magenta' } else { 'Gray' }) '(kein MX – kein Mailempfang)'
        Write-Row 'SPF'   ($o.SPF -split ' \|\| ') $(if ($o.SPF) { 'Gray' } else { 'Red' }) '(FEHLT)'
        Write-Row 'DMARC' $o.DMARC $(if ($o.DMARC) { 'Gray' } else { 'Red' }) '(FEHLT)'
        Write-Row 'DKIM'  (@($o.DKIM1, $o.DKIM2) | Where-Object { $_ }) 'Gray' '(keine M365-Selektoren)'
        Write-Row 'Autodisc.' $o.Autodiscover
        Write-Row 'CAA'   ($o.CAA -split ', ')
        Write-Row 'TXT'   ($o.TXT -split ' \|\| ')
    }
}
Write-Progress -Activity 'Domain-Check' -Completed

#endregion

#region Auswertung -------------------------------------------------------------

Write-Host ''
Write-Host ('=' * 90) -ForegroundColor DarkGray
Write-Host 'AUSWERTUNG' -ForegroundColor Cyan
Write-Host ('=' * 90) -ForegroundColor DarkGray

$results | Group-Object Status | Sort-Object Count -Descending | ForEach-Object {
    Write-Host ('  {0,-28} {1,4}' -f $_.Name, $_.Count)
}

# Domains gruppiert nach IP (zeigt, welche Domains auf denselben Server zeigen)
$byIp = $results | Where-Object A | ForEach-Object {
    $r = $_; $r.A -split ', ' | ForEach-Object { [pscustomobject]@{ IP = $_; Domain = $r.Domain } }
} | Group-Object IP | Sort-Object Count -Descending

if ($byIp) {
    Write-Host ''
    Write-Host 'Domains je IP-Adresse:' -ForegroundColor Cyan
    foreach ($g in $byIp) {
        Write-Host ('  {0,-16} ({1}) ' -f $g.Name, $g.Count) -NoNewline -ForegroundColor Green
        Write-Host (($g.Group.Domain) -join ', ')
    }
}

$redirs = $results | Where-Object RedirectTo
if ($redirs) {
    Write-Host ''
    Write-Host 'Weiterleitungen:' -ForegroundColor Cyan
    $redirs | ForEach-Object { Write-Host ('  {0,-35} -> {1}' -f $_.Domain, $_.RedirectTo) -ForegroundColor Yellow }
}

if ($All) {
    Write-Host ''
    Write-Host 'Mail-Übersicht:' -ForegroundColor Cyan
    $results | Select-Object Domain,
        @{ n = 'MX';    e = { if ($_.M365Mail) { 'M365' } elseif ($_.MX) { 'Andere' } else { '-' } } },
        @{ n = 'SPF';   e = { if ($_.SPF) { 'ok' } else { 'FEHLT' } } },
        @{ n = 'DMARC'; e = { if ($_.DMARC -match 'p=(\w+)') { "p=$($Matches[1])" } elseif ($_.DMARC) { 'ok' } else { 'FEHLT' } } },
        @{ n = 'DKIM';  e = { if ($_.DKIM1 -and $_.DKIM2) { 'ok' } elseif ($_.DKIM1 -or $_.DKIM2) { 'teilw.' } else { '-' } } },
        @{ n = 'Autodiscover'; e = { if ($_.Autodiscover) { 'ok' } else { '-' } } } |
        Format-Table -AutoSize | Out-Host
}

if ($ExportCsv) {
    $results | Export-Csv -Path $ExportCsv -NoTypeInformation -Delimiter ';' -Encoding UTF8
    Write-Host "CSV exportiert: $ExportCsv" -ForegroundColor Cyan
}

Write-Host ''

#endregion

if ($PassThru) { $results }
