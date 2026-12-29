---
id: permissoes
titulo: Permissões do Claude Code e regras aprendidas
resumo: O cartão "Claude pede permissão" na ilha, "Permitir uma vez" e "Sempre neste projeto", a sugestão depois de aprovar várias vezes, remover regras e o que o Jarbas nunca aprende.
apelidos:
  - claude pede permissão
  - cartão de permissão
  - permitir uma vez
  - sempre neste projeto
  - regra aprendida
  - regras aprendidas
  - aprender regra
  - estilo de uso
  - eu decido ele me avisa
  - equilibrado
  - mais automático
  - deixar sempre liberado
  - permite
  - o claude está esperando minha resposta
onde: Ilha ou dock: cartão "Claude pede permissão"; Menu → Trabalho → Projetos (aba Regras) (regras aprendidas e estilo de uso)
quem: [interface, voz]
cobre:
  - tela:Cartão de permissão
---

## O que é

Quando uma sessão do Claude Code quer fazer algo que as regras do projeto não liberam (rodar um comando novo, buscar numa página, usar uma ferramenta), o Jarbas mostra um cartão no topo da ilha (ou do dock): "Claude pede permissão #N", com a ferramenta, a sessão, a pasta e o texto exato do pedido, marcado como "Comando vindo da sessão (não verificado)". A ilha abre sozinha quando há um cartão esperando. Você responde no cartão em vez de ir até a janela da sessão. Um cartão vale 90 segundos: sem resposta, ele some e o pedido volta ao prompt do terminal do Claude, como antes (nada é aprovado por demora). Se a sessão parar com o cartão aberto, ele fecha como "cancelado".

Os botões: **Permitir uma vez**, **Sempre neste projeto** (aprende uma regra para esse comando exato), às vezes um segundo "Sempre" para o comando com argumentos simples (por exemplo `pnpm test` com `--filter api`), e **Recusar**. Só pedidos que o Jarbas considera seguros de aprender oferecem "Sempre".

Depois de aprovar o mesmo comando por clique algumas vezes, o Jarbas pergunta numa faixa pequena "Você já liberou … vezes. Deixar sempre liberado neste projeto?", com **Sempre neste projeto** e **Agora não**. "Agora não" silencia essa sugestão pelas próximas 10 aprovações.

O **estilo de uso** só decide o que o Jarbas aprende: "Eu decido, ele me avisa" (só Permitir uma vez e Recusar; sugere regra depois de 3 aprovações), "Equilibrado" (recomendado; tem "Sempre neste projeto" e sugere depois de 3) e "Mais automático" (igual ao Equilibrado, mas sugere já na 2ª). Nos Primeiros passos ele acompanha a resposta a "Quanto posso fazer sozinho?" (Perguntar sempre → Eu decido; Automático → Equilibrado); em Projetos → Regras você troca à vontade. O seletor não muda o nível de autonomia.

## Como usar por voz

Para um pedido comum, diga "permite" (se for o único cartão aberto) ou "confirmo N" / "recuso N" com o número do cartão; isso vale só como **Permitir uma vez**, nunca como regra. Com mais de um cartão aberto, "permite" não faz nada e o Jarbas pede o número. Pedido destrutivo, pedido que mexe fora da pasta do projeto ou que muda de pasta, e edição de arquivos: a voz nunca libera, só o clique. "Sempre" nunca é por voz nem por texto digitado. Uma rotina nunca responde um cartão.

## Como usar pela interface

- Clique em **Permitir uma vez**, **Sempre neste projeto** ou **Recusar** no cartão. **Permitir uma vez** num pedido comum vale na hora, com o clique ou com Enter; "sim" (dito na escuta que abre depois da fala do Jarbas, ou digitado) também vale quando há um só pedido aberto. Num pedido destrutivo, só o clique real do mouse libera (Enter, Espaço, voz e texto não), depois de uma pequena pausa e de rolar o texto até o fim. Os botões "Sempre neste projeto" guardam uma regra e por isso mantêm sempre o clique real e a pausa. Recusar funciona pelo teclado.
- Pedido destrutivo ou ilegível aparece com "⚠ destrutivo", o que faz e o que pode acontecer, e só tem **Permitir uma vez** e **Recusar**: sem "Sempre", e só o clique do mouse libera.
- Menu → Trabalho → Projetos (aba Regras): abaixo dos "Comandos liberados" fica a lista **Regras aprendidas**, com o tipo (comando exato, comando com argumentos simples, site, ferramenta MCP), o texto, a data e a origem (pelo cartão ou pela sugestão). **Remover** tira a regra na hora. O seletor **Estilo de uso** troca o estilo.
- Primeiros passos: o passo **Estilo de uso** (veja a página primeiros-passos).

## Limites e segurança

O que o Jarbas nunca aprende, nem com o seu clique: comando destrutivo ou ilegível, comandos com ; & | < > $ aspas e outros símbolos de shell, pastas de segredo e configuração de agente (`.claude`, `.mcp.json`…), caminhos fora do projeto, mudança de pasta, rede que escreve (DELETE, PUT, PATCH, `git push`, `npm publish`, instalar pacotes) e programas que rodam código arbitrário (`node x.js`, `python`, `npx`, `pnpm exec`). Esses podem continuar sendo liberados à mão em Regras do projeto, por sua conta e risco. Só entram na regra ferramentas de desenvolvimento conhecidas (testes, lint, build, `git status` e parecidos), sempre o comando exato; a versão com argumentos só existe para alguns comandos e só aceita argumentos simples, e é conferida a cada uso. Liberar `pnpm test` equivale a deixar a sessão rodar os scripts de teste do projeto, que ela pode editar.

Regras de site valem só para o endereço exato (https, sem porta nem usuário); regras de ferramenta MCP valem só para o nome exato e nunca para as que apagam, escrevem, enviam ou executam. Uma regra editada à mão no banco para algo que não pode ser aprendido é ignorada. O texto do comando e o título que vêm da sessão são tratados como dados não confiáveis: aparecem como texto puro, com caracteres de controle e invisíveis mostrados como ⟨U+XXXX⟩. A auditoria guarda só códigos e contagens, nunca o comando, o texto nem o caminho; a contagem das aprovações usa uma impressão digital irreversível, não o comando.

## Perguntas frequentes

**Não aparece o botão "Sempre neste projeto".** O pedido é destrutivo, não é aprendível (veja os limites), ou o estilo é "Eu decido".

**Aprendi uma regra sem querer.** Menu → Trabalho → Projetos (aba Regras), em "Regras aprendidas", clique em Remover.

**O cartão sumiu e o Claude pediu no terminal.** O cartão vale 90 segundos, ou não havia o Jarbas aberto para responder; o prompt do terminal continua valendo e nada foi aprovado.

**"Mais automático" libera tudo?** Não. É só um estilo de aprendizado; o nível de autonomia continua o que você escolheu em Autonomia (página autonomia), e destrutivo sempre pede o botão.

**Posso dizer "sempre permite"?** Não: regra só por clique.
