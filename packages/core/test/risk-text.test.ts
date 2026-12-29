import { describe, expect, it } from 'vitest';
import { describeRisk } from '../src/index';

const CASES: readonly (readonly [string, string, string])[] = [
  // [command, the "does" sentence, a fragment of the "may" sentence]
  ['rm -rf dist', 'Apaga a pasta `dist` e tudo dentro, sem lixeira.', 'se perdem'],
  ['rm -rf dist build', 'Apaga a pasta `dist` e mais 1 item e tudo dentro, sem lixeira.', 'se perdem'],
  ['rm notas.txt', 'Apaga `notas.txt`, sem lixeira.', 'só volta'],
  ['rm -rf notas.txt', 'Apaga `notas.txt`, sem lixeira.', 'só volta'],
  ['rmdir build', 'Apaga a pasta `build` e tudo dentro, sem lixeira.', 'se perdem'],
  ['rd /s /q build', 'Apaga a pasta `build` e tudo dentro, sem lixeira.', 'se perdem'],
  ['del /q x.log', 'Apaga `x.log`, sem lixeira.', 'só volta'],
  ['Remove-Item -Recurse -Force .\\out', 'Apaga a pasta `.\\out` e tudo dentro, sem lixeira.', 'se perdem'],
  ['Remove-Item -Path dist -Recurse', 'Apaga a pasta `dist` e tudo dentro, sem lixeira.', 'se perdem'],
  ['bash -c "rm -rf dist"', 'Apaga a pasta `dist` e tudo dentro, sem lixeira.', 'se perdem'],
  ['git push --force origin main', 'Reescreve o histórico do git no servidor (force push).', 'commits de outras pessoas'],
  ['git push -f', 'Reescreve o histórico do git no servidor (force push).', 'commits'],
  ['git push origin --delete velho', 'Apaga uma branch ou tag no servidor remoto (git push --delete).', 'perde a referência'],
  ['git reset --hard HEAD~1', 'Descarta todas as alterações não commitadas e volta ao commit indicado (git reset --hard).', 'se perde'],
  ['git clean -fdx', 'Apaga os arquivos que o git não acompanha (git clean).', 'somem'],
  ['git branch -D feature', 'Apaga a branch `feature`.', 'sem referência'],
  ['git stash drop', 'Apaga o que foi guardado no stash.', 'se perdem'],
  ['curl -X DELETE https://api.exemplo.com/item/1', 'Envia DELETE para `api.exemplo.com`.', 'apagar dados no servidor'],
  ['curl --request=PUT https://user:senha@api.exemplo.com:8443/x', 'Envia PUT para `api.exemplo.com:8443`.', 'sobrescrever'],
  ['wget --method=PATCH https://x.dev/a', 'Envia PATCH para `x.dev`.', 'alterar dados'],
  ['irm https://api.exemplo.com/x -Method Delete', 'Envia DELETE para `api.exemplo.com`.', 'apagar dados'],
  ['http DELETE api.exemplo.com/x', 'Envia DELETE para `api.exemplo.com`.', 'apagar dados'],
  ['curl -X $M https://x.dev', 'Envia uma requisição HTTP para `x.dev` com um método que não dá para ler.', 'apagar ou sobrescrever'],
  ['mv a.txt b.txt', 'Move ou renomeia `a.txt` para `b.txt`, sobrescrevendo o destino se ele já existir.', 'destino'],
  ['echo oi > saida.txt', 'Grava em `saida.txt`, apagando o que já estiver lá.', 'anterior'],
  ['echo oi >> log.txt', 'Acrescenta texto ao final de `log.txt`.', 'já existe'],
  ['kill -9 1234', 'Encerra processos (kill).', 'não salvo'],
];

describe('describeRisk', () => {
  for (const [line, does, may] of CASES) {
    it(`describes: ${line}`, () => {
      const t = describeRisk(line);
      expect(t?.does).toBe(does);
      expect(t?.may).toContain(may);
    });
  }

  it('is undefined for a safe command', () => {
    expect(describeRisk('ls -la')).toBeUndefined();
    expect(describeRisk('curl https://example.com')).toBeUndefined();
    expect(describeRisk('curl -X GET https://example.com')).toBeUndefined();
  });

  it('describes an unreadable line without echoing it', () => {
    const t = describeRisk('echo $(rm -rf segredo)');
    expect(t?.does).toContain('não consegue analisar');
    expect(t?.does).not.toContain('segredo');
  });

  it('falls back to the classifier reason', () => {
    const t = describeRisk('chmod 777 x');
    expect(t?.does).toContain('Comando classificado como destrutivo');
    expect(t?.may.length).toBeGreaterThan(0);
  });

  it('never carries credentials, backticks, control characters or a long name', () => {
    const t = describeRisk('curl -X DELETE https://admin:hunter2@api.exemplo.com/x');
    expect(JSON.stringify(t)).not.toContain('hunter2');
    expect(JSON.stringify(t)).not.toContain('admin');
    const long = describeRisk(`rm -rf ${'a'.repeat(300)}`);
    expect(long!.does.length).toBeLessThanOrEqual(200);
    expect(long!.does).toContain('…');
    // a backtick makes the line unreadable (and is never repeated); inside a single-quoted name it is dropped
    expect(describeRisk('rm -rf "a`b"')?.does).toContain('não consegue analisar');
    expect(describeRisk("rm -rf 'a`b'")?.does).toBe('Apaga a pasta `ab` e tudo dentro, sem lixeira.');
  });

  it('a long path keeps its end, where the name of what is deleted is', () => {
    const t = describeRisk('rm -rf /home/jonata/projetos/um/caminho/bem/comprido/que/passa/do/limite/de/exibicao/dist');
    expect(t?.does.startsWith('Apaga a pasta `…')).toBe(true);
    expect(t?.does).toContain('/exibicao/dist` e tudo dentro');
  });

  it('always stays within the protocol bounds', () => {
    for (const [line] of CASES) {
      const t = describeRisk(line)!;
      expect(t.does.length).toBeLessThanOrEqual(200);
      expect(t.may.length).toBeLessThanOrEqual(200);
      expect(t.does).not.toMatch(/[\u0000-\u001f]/);
    }
  });
});
