import { describe, expect, it } from 'vitest';
import { classifyCommand, inspectCommand } from '../src/index';

/** Network writes (decided 2026-11-02): DELETE, PUT and PATCH are destructive, in every spelling a shell accepts. */
const WRITES: readonly string[] = [
  // curl
  'curl -X DELETE https://api.exemplo.com/item/1', 'curl -XDELETE https://x/y', 'curl -X PUT -d @a.json https://x/y', 'curl -XPATCH https://x/y',
  'curl --request DELETE https://x/y', 'curl --request=PUT https://x/y', 'curl --req DELETE https://x/y', 'curl --reques=PATCH https://x/y',
  'curl -sSX DELETE https://x/y', 'curl -s -X delete https://x/y', 'curl -X Put https://x/y', 'curl https://x/y -X DELETE',
  'curl -X "DELETE" https://x/y', "curl -X 'PUT' https://x/y", 'curl -X D""ELETE https://x/y', 'curl -X DEL""ETE https://x/y',
  'curl -T arquivo.txt https://x/up', 'curl --upload-file arquivo.txt https://x/up', 'curl --upload-file=a.txt https://x/up', 'curl -sT a.txt https://x/up',
  // programs by path, extension, case, wrappers and shells
  'CURL.EXE -X DELETE https://x', '/usr/bin/curl -X DELETE https://x', 'C:\\Windows\\System32\\curl.exe -X PUT https://x', 'cu^rl -X DELETE https://x',
  'env curl -X DELETE https://x', 'timeout 5 curl -X DELETE https://x', 'xargs curl -X DELETE', 'nohup curl -X PUT https://x &',
  'bash -c "curl -X DELETE https://x"', "sh -c 'curl --request=PUT https://x'", 'cmd /c curl -X DELETE https://x', 'pwsh -Command "curl -X DELETE https://x"',
  'echo ok && curl -X DELETE https://x', 'curl -s https://x | tee a | curl -X PUT -d @- https://y',
  'find . -name "*.json" -exec curl -X PUT -d @{} https://x \\;',
  // a method nobody can read is as risky as DELETE
  'curl -X $METHOD https://x', 'curl --request=$M https://x', 'curl -X %M% https://x',
  // wget
  'wget --method=DELETE https://x/y', 'wget --method DELETE https://x/y', 'wget --method=put --body-data=x https://x/y', 'wget --method=PATCH https://x/y',
  'wget --met=DELETE https://x/y', 'wget -q -O- --method=DELETE https://x/y',
  // PowerShell
  'Invoke-WebRequest -Uri https://x/y -Method Delete', 'Invoke-RestMethod -Uri https://x/y -Method Put -Body $b', 'iwr https://x -Method Patch',
  'irm https://x -Method DELETE', 'irm https://x -Method:Delete', 'irm https://x -Method "Put"', "irm https://x -Method 'Patch'", 'irm https://x -me Delete',
  'irm https://x -Meth Put', 'Invoke-WebRequest https://x -CustomMethod DELETE', 'iwr -Uri https://x -method delete', 'IRM https://x -METHOD PUT',
  'curl -Method Delete https://x', 'wget -Method Put https://x', 'irm https://x -Method $m', 'powershell -c "irm https://x -Method Delete"',
  'pwsh -NoProfile -Command iwr https://x -Method Put', 'cmd /c powershell -c "iwr https://x -Method Patch"',
  // httpie and xh
  'http DELETE https://x/y', 'http PUT https://x/y name=a', 'http PATCH :3000/item/1 done:=true', 'https DELETE x.com/y', 'http -f PUT https://x/y',
  'http -a user:pass DELETE https://x/y', 'http --auth user:pass --follow PUT https://x', 'httpie DELETE https://x', 'xh DELETE https://x', 'xhs PUT https://x',
  'http delete https://x', 'http $M https://x',
];

/** Reading (GET, HEAD) and POST stay as before: not flagged by the network rule. */
const NOT_WRITES: readonly string[] = [
  'curl https://example.com', 'curl -X GET https://x', 'curl -XGET https://x', 'curl --request GET https://x', 'curl -X HEAD https://x', 'curl -I https://x',
  'curl --head https://x', 'curl -X POST -d a=1 https://x', 'curl -d a=1 https://x', 'curl --request=POST https://x', 'curl -s -H "X-Method: DELETE" https://x',
  'curl -H "Accept: application/json" https://x/delete', 'curl https://x/api/put', 'curl https://x?method=DELETE', 'curl -X OPTIONS https://x',
  'wget https://x -qO-', 'wget --method=GET https://x -qO-', 'wget --method=HEAD -qO- https://x', 'wget --post-data=a=1 -qO- https://x',
  'Invoke-WebRequest https://x', 'iwr https://x -Method Get', 'irm https://x -Method Head', 'irm https://x -Method Post -Body $b', 'irm https://x -Method:Get',
  'iwr https://x -TimeoutSec 5', 'irm https://x -Headers $h', 'irm https://x/delete',
  'http GET https://x', 'http https://x', 'http POST https://x a=1', 'http :3000/put', 'http --follow https://x/delete', 'https x.com/patch', 'xh https://x',
];

describe('network writes are destructive', () => {
  for (const line of WRITES) {
    it(`flags: ${line}`, () => {
      const v = classifyCommand(line);
      // either destructive (the normal case) or unparseable (the lexer refuses it): both ask, never "safe"
      expect(v.kind, JSON.stringify(v)).not.toBe('safe');
    });
  }

  it('names the method in the reason (a fixed text, never the command)', () => {
    for (const [line, method] of [
      ['curl -X DELETE https://api.exemplo.com/x', 'DELETE'],
      ['curl --request=put https://x', 'PUT'],
      ['wget --method=PATCH https://x', 'PATCH'],
      ['irm https://x -Method Delete', 'DELETE'],
      ['http PUT https://x', 'PUT'],
      ['curl -T a.txt https://x', 'PUT'],
    ] as const) {
      const v = classifyCommand(line);
      expect(v.kind).toBe('destructive');
      if (v.kind === 'destructive') {
        expect(v.reasons.some((r) => r.includes(`requisição HTTP ${method}`)), line).toBe(true);
        expect(v.reasons.join('')).not.toContain('exemplo');
      }
    }
  });

  it('keeps the other reasons next to the network one', () => {
    const v = classifyCommand('curl -X DELETE -o out.json https://x');
    expect(v.kind).toBe('destructive');
    if (v.kind === 'destructive') {
      expect(v.reasons.some((r) => r.includes('curl grava arquivo'))).toBe(true);
      expect(v.reasons.some((r) => r.includes('requisição HTTP DELETE'))).toBe(true);
    }
  });

  it('inner commands of a wrapper are seen too', () => {
    const progs = inspectCommand('env curl -X DELETE https://x').commands.map((c) => c.words[0]!.bare);
    expect(progs).toContain('curl');
  });
});

describe('GET, HEAD and POST are not network writes', () => {
  for (const line of NOT_WRITES) {
    it(`does not flag: ${line}`, () => {
      const v = classifyCommand(line);
      // a line may be destructive for another reason, but never because of a network write
      if (v.kind === 'destructive') expect(v.reasons.join(' | '), line).not.toContain('requisição HTTP');
      else expect(v.kind, JSON.stringify(v)).toBe('safe');
    });
  }
});
