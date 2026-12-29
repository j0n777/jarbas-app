# skills-proof

Prova real da Frente 4 (Skills). Roda à mão, nunca em CI nem nos testes (`pnpm test` não a toca).

## O que ela usa

- o `claude` real deste PC (alguns tokens da assinatura; nada pago de terceiros);
- um `jarbasd` isolado: pasta de dados nova em `E:\jarbas-test-tmp\skills-proof-<data>` e porta livre;
- o projeto de prova `C:\Users\Ana\jarbas-prova` (opção `--project`).

Não usa mouse nem teclado, não abre o Electron e não faz rede (nenhuma fonte de skill é consultada).

## Como rodar

Na raiz do repositório (ou do worktree), com o PC em uso normal:

```
node --import tsx tools/skills-proof/skills-proof.mjs
```

Opções: `--project <pasta>` e `--wait-ms <ms>` (espera por sessão; padrão 120000). O `--import tsx` é preciso porque o passo 6 roda o `RoutineRunner` real do desktop (arquivo TypeScript).

## Passos

1. sobe o `jarbasd` isolado com o `claude` real e registra o projeto de prova;
2. guarda o hash de `~/.claude/skills` e de `~/.claude/settings.json` (e a lista de pastas);
3. coloca no banco uma proposta de skill pendente chamada `prova-eco` (o papel da Frente 3);
4. prévia (o texto inteiro do rascunho), aprovação pelo hash mostrado, arquivo igual no disco com `disable-model-invocation: true`, proposta aprovada;
5. `run_skill`: uma sessão real do Claude roda `/jarbas-skills:prova-eco <nonce>`; os cartões de permissão são respondidos pelo script como o usuário faria, **só** para o Write/Edit do arquivo da prova (qualquer outro cartão é negado e aparece no relatório); o arquivo `skill-proof-<nonce>.txt` precisa aparecer com `PROVA-<nonce>`;
6. o mesmo por uma rotina (`RoutineRunner` real com uma ponte para este daemon), com outro nonce;
7. prova negativa: troca 1 byte do `SKILL.md` da base, o Jarbas manda a skill para a quarentena, `run_skill` é recusado e uma sessão que pede a skill pelo comando **não** a roda; depois restaura a versão aprovada pela aprovação do hash mostrado;
8. confere que `~/.claude/skills` e `settings.json` estão idênticos ao passo 2, remove a skill, apaga os arquivos de prova e imprime `OK` ou `FALHOU` por passo. O código de saída é diferente de 0 se qualquer passo falhar.

## Passo manual opcional (a parte de clique real)

O clique real e a confirmação nativa só se provam na interface: abrir **Menu → Capacidades → Skills**, ver a aba Propostas (com uma proposta pendente), clicar em **Ver conteúdo e aprovar** e depois em **Aprovar e instalar**; para uma skill vinda de fora (GitHub ou Hermes) aparece a janela nativa de confirmação.

## Se falhar

- Passo 5 ou 6 sem arquivo: veja se o `claude` pediu algo além do Write da prova (o relatório lista os cartões negados) e se a pasta do projeto de prova é de confiança para o Claude.
- Passo 7: se a sessão sem skill criar o arquivo, a skill ainda estava no plugin: é um defeito da quarentena, não do script.
