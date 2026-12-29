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
  - aprovação por missão
  - aprovar por missão
  - quem decide a aprovação
  - codex pede permissão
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

**Aprovação por missão.** É um interruptor por projeto, desligado por padrão, em Menu → Voz e autonomia → Autonomia ("Missão", na linha do projeto). Ligar só vale com clique do mouse; voz, texto digitado, rotina e o cérebro não ligam. Só vale para projeto registrado (sessão aberta numa subpasta não conta) e fica parado no nível Planejar.

Ligado, um comando de uma sessão Claude Code ou Codex roda sem cartão quando as duas coisas valem: as travas fixas já o consideram inofensivo (dentro do projeto, sem programa de rede, sem segredos, nada destrutivo ou ilegível, sem código passado na própria linha, como `node -e`, e sem palavras de publicação como deploy ou publish) e quem decide responde que ele serve ao que você pediu àquela sessão. Dúvida, erro ou demora: o cartão de sempre. Destrutivo sempre pede o seu clique.

Busca de texto (Grep) numa pasta do projeto passa sem consulta quando o Jarbas percorre a pasta e não encontra arquivo com cara de segredo (como `.env` e chaves) nem atalho para fora. Pasta grande demais para conferir vai para o cartão.

**Quem decide** é uma escolha só, para todos os projetos, no mesmo diálogo:

- **Automático** (padrão): o Hermes, no perfil `default`, quando está instalado; senão o Claude.
- **Hermes** (você escolhe o perfil): decide com o que lembra de você, tem até 60 s e usa os créditos daquele perfil.
- **Claude** (modelo pequeno, haiku): mais rápido, tem até 25 s e usa a sua cota do Claude.

Quem decide roda sem nenhuma ferramenta e só responde sim, não ou incerto. Se o escolhido falhar, demorar ou tiver dúvida, aparece o cartão: o outro nunca assume no lugar. O teto é de 400 conferências por dia; passado o teto, ou com quatro conferências já em andamento, vai para o cartão.

A "missão" são os últimos textos mandados à sessão pelo Jarbas (pedido inicial, voz, conversa, caixa de envio). O que você digita direto no terminal não é visto; sem nenhum texto pelo Jarbas, vai tudo para cartão.

A janela da sessão mostra a contagem, por exemplo "12 liberados · 1 com você": pedidos resolvidos sem cartão (por regra ou pela missão) e pedidos que foram para cartão.

**No Codex.** O Jarbas só liga o seu hook quando a sessão abre com a opção ligada: reabra as sessões já abertas. Na primeira vez, o próprio Codex mostra a tela "Hooks need review" e você precisa confiar no hook do Jarbas (o Jarbas nunca responde essa tela). Com o hook, os pedidos do Codex passam pelas mesmas travas, regras do projeto e nível de autonomia e viram cartão "Codex pede permissão". Sem a opção, o Codex pergunta na própria janela, como antes. No Windows, comando fora da raiz do projeto ou com sintaxe do PowerShell que o Jarbas não lê sempre pede cartão. Desligar a opção para de liberar pela missão na hora; uma sessão Codex já aberta com o hook continua mostrando cartões até ser reaberta.

## Limites e segurança

O que o Jarbas nunca aprende, nem com o seu clique: comando destrutivo ou ilegível, comandos com ; & | < > $ aspas e outros símbolos de shell, pastas de segredo e configuração de agente (`.claude`, `.mcp.json`…), caminhos fora do projeto, mudança de pasta, rede que escreve (DELETE, PUT, PATCH, `git push`, `npm publish`, instalar pacotes) e programas que rodam código arbitrário (`node x.js`, `python`, `npx`, `pnpm exec`). Esses podem continuar sendo liberados à mão em Regras do projeto, por sua conta e risco. Só entram na regra ferramentas de desenvolvimento conhecidas (testes, lint, build, `git status` e parecidos), sempre o comando exato; a versão com argumentos só existe para alguns comandos e só aceita argumentos simples, e é conferida a cada uso. Liberar `pnpm test` equivale a deixar a sessão rodar os scripts de teste do projeto, que ela pode editar.

Regras de site valem só para o endereço exato (https, sem porta nem usuário); regras de ferramenta MCP valem só para o nome exato e nunca para as que apagam, escrevem, enviam ou executam. Uma regra editada à mão no banco para algo que não pode ser aprendido é ignorada. O texto do comando e o título que vêm da sessão são tratados como dados não confiáveis: aparecem como texto puro, com caracteres de controle e invisíveis mostrados como ⟨U+XXXX⟩. A auditoria guarda só códigos e contagens, nunca o comando, o texto nem o caminho; a contagem das aprovações usa uma impressão digital irreversível, não o comando.

**O que a aprovação por missão não faz.** Não aprova edição de arquivos, site nem ferramenta MCP (só comando de terminal), não lê o que o comando vai fazer por dentro e não garante que ele é seguro: um teste ou script do projeto, que a sessão pode editar, roda o que estiver escrito nele. Ligue só em projeto em que você confia.

## Perguntas frequentes

**Não aparece o botão "Sempre neste projeto".** O pedido é destrutivo, não é aprendível (veja os limites), ou o estilo é "Eu decido".

**Aprendi uma regra sem querer.** Menu → Trabalho → Projetos (aba Regras), em "Regras aprendidas", clique em Remover.

**O cartão sumiu e o Claude pediu no terminal.** O cartão vale 90 segundos, ou não havia o Jarbas aberto para responder; o prompt do terminal continua valendo e nada foi aprovado.

**"Mais automático" libera tudo?** Não. É só um estilo de aprendizado; o nível de autonomia continua o que você escolheu em Autonomia (página autonomia), e destrutivo sempre pede o botão.

**Posso dizer "sempre permite"?** Não: regra só por clique.
