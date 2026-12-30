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
  - autorizo
  - aprovar por voz
  - aceitar minha voz também em pedido destrutivo
  - o claude está esperando minha resposta
  - aprovação por missão
  - aprovar por missão
  - quem decide a aprovação
  - codex pede permissão
  - gemini pede permissão
  - antigravity pede permissão
  - opencode pede permissão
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

Com a voz ligada, o Jarbas avisa em voz alta quando um cartão sobra para você (regras e aprovação por missão já passaram por ele): "Jarbas pede: pedido 7: Claude Code, na sessão Loja, quer editar arquivos; autoriza ou não?". Ele diz o agente, o nome da sessão, o tipo de pedido em palavras dele mesmo e o número. Nunca lê o comando, o caminho, o endereço nem outro texto escrito pela sessão. Com vários cartões, avisa um de cada vez: o próximo só depois que o anterior for respondido ou terminar. Um cartão que termina antes da fala não é anunciado.

Depois da fala abre a escuta de sempre, sem precisar da palavra de ativação, e a resposta vale só para o cartão que acabou de ser anunciado. A frase inteira precisa ser uma destas:

- **Sim**: "sim", "autorizo", "sim, autorizo", "pode", "pode sim", "pode fazer", "permito", "permite", "aprovo", "aprovado", "libera", "confirmo", "confirma", "manda ver".
- **Não**: "não", "não autorizo", "não pode", "nega", "nego", "recuso", "recusa", "não permito", "não aprovo", "negado".
- **Com número**: "autorizo o três", "não autorizo o três", "confirmo 3", "recuso 3".

Qualquer outra coisa ("sim, mas…", "não sei", uma frase mais longa) não vale: nada muda, o Jarbas diz que não entendeu e o cartão continua lá. "cancela" e "para" continuam parando a escuta, nunca recusam um cartão. Fora dessa escuta, "Jarbas, autorizo" vale só se houver exatamente um cartão aberto e ele já tiver sido anunciado; senão o Jarbas pede o número.

O sim pela voz vale como **Permitir uma vez**, nunca como regra. O não sempre vale, até num pedido destrutivo. O que o sim pode liberar:

- **"sim" basta:** comando sem risco e edição de arquivo comum, os dois dentro do projeto, leitura, página ou busca na internet e ferramenta externa (MCP) cujo nome é de leitura.
- **Só o clique:** edição ou comando fora da pasta do projeto; edição (ou comando que cite o arquivo) da configuração de agente ou de automação, como `.claude`, `.mcp.json`, `.codex`, `CLAUDE.md`, `AGENTS.md`, `.git`, `.husky`, `.github` e `.env`; edição sem caminho que dê para ler; comando ilegível; conexão nova.
- **Só o clique, a não ser com a chave abaixo:** pedido destrutivo, ferramenta MCP que não é de leitura e ferramenta que o Jarbas não conhece.

A frase diz o que é pedido ("rodar os testes", "enviar código para o servidor do git", "editar um arquivo fora do projeto", "mudar a configuração do agente"); num comando com mais de uma parte, diz a de maior efeito e avisa "e mais comandos".

**Pedido destrutivo ou de ferramenta desconhecida.** Por padrão, só o clique libera. Em Menu → Voz e autonomia → Autonomia há a chave **Aceitar minha voz também em pedido destrutivo**, desligada por padrão e ligada só com clique do mouse (voz, texto digitado, rotina e o cérebro não ligam). Ligada, esses pedidos só são liberados pela frase com o número: "autorizo o pedido 7" ou "confirmo 7"; um "sim" solto nunca libera, e o Jarbas diz a frase ao anunciar. Ligue sabendo que quem estiver perto do microfone, ou um áudio tocando, também pode dizer a frase.

Se a fala do Jarbas falhar no meio (motor de voz caiu ou não respondeu), o cartão não conta como ouvido.

Enquanto o Jarbas fala, o microfone não transcreve, então a própria fala dele não responde o cartão. Só a fala dita na escuta ou depois de "Jarbas" (ou das palmas) responde um cartão. Texto digitado na conversa segue as regras de antes (abaixo); rotina, cérebro, saída de sessão e agente externo nunca respondem. "Sempre" nunca é por voz nem por texto digitado. A auditoria registra que a resposta foi por voz, a decisão e se a chave estava ligada, sem as palavras ditas.

## Como usar pela interface

- Clique em **Permitir uma vez**, **Sempre neste projeto** ou **Recusar** no cartão. **Permitir uma vez** num pedido comum vale na hora, com o clique ou com Enter; "sim" digitado também vale quando há um só pedido aberto e ele é inofensivo (edição de arquivos e comando fora da pasta, não; pela voz, veja acima). Num pedido destrutivo, o clique real do mouse libera (Enter, Espaço e texto não; a voz só com a chave acima), depois de uma pequena pausa e de rolar o texto até o fim. Os botões "Sempre neste projeto" guardam uma regra e por isso mantêm sempre o clique real e a pausa. Recusar funciona pelo teclado.
- Pedido destrutivo ou ilegível aparece com "⚠ destrutivo", o que faz e o que pode acontecer, e só tem **Permitir uma vez** e **Recusar**: sem "Sempre", e só o clique do mouse libera.
- Menu → Trabalho → Projetos (aba Regras): abaixo dos "Comandos liberados" fica a lista **Regras aprendidas**, com o tipo (comando exato, comando com argumentos simples, site, ferramenta MCP), o texto, a data e a origem (pelo cartão ou pela sugestão). **Remover** tira a regra na hora. O seletor **Estilo de uso** troca o estilo.
- Primeiros passos: o passo **Estilo de uso** (veja a página primeiros-passos).

**Aprovação por missão.** É um interruptor por projeto, desligado por padrão, em Menu → Voz e autonomia → Autonomia ("Missão", na linha do projeto). Ligar só vale com clique do mouse; voz, texto digitado, rotina e o cérebro não ligam. Só vale para projeto registrado (sessão aberta numa subpasta não conta) e fica parado no nível Planejar.

Ligado, um comando de uma sessão Claude Code, Codex, Gemini (Antigravity) ou OpenCode roda sem cartão quando as duas coisas valem: as travas fixas já o consideram inofensivo (dentro do projeto, sem programa de rede, sem segredos, nada destrutivo ou ilegível, sem código passado na própria linha, como `node -e`, e sem palavras de publicação como deploy ou publish) e quem decide responde que ele serve ao que você pediu àquela sessão. Dúvida, erro ou demora: o cartão de sempre. Destrutivo sempre pede o seu clique.

Busca de texto (Grep) numa pasta do projeto passa sem consulta quando o Jarbas percorre a pasta e não encontra arquivo com cara de segredo (como `.env` e chaves) nem atalho para fora. Pasta grande demais para conferir vai para o cartão.

**Quem decide** é uma escolha só, para todos os projetos, no mesmo diálogo:

- **Automático** (padrão): o Hermes, no perfil `default`, quando está instalado; senão o Claude.
- **Hermes** (você escolhe o perfil): decide com o que lembra de você, tem até 60 s e usa os créditos daquele perfil.
- **Claude** (modelo pequeno, haiku): mais rápido, tem até 25 s e usa a sua cota do Claude.

Quem decide roda sem nenhuma ferramenta e só responde sim, não ou incerto. Se o escolhido falhar, demorar ou tiver dúvida, aparece o cartão: o outro nunca assume no lugar. O teto é de 400 conferências por dia; passado o teto, ou com quatro conferências já em andamento, vai para o cartão.

A "missão" são os últimos textos mandados à sessão pelo Jarbas (pedido inicial, voz, conversa, caixa de envio). O que você digita direto no terminal não é visto; sem nenhum texto pelo Jarbas, vai tudo para cartão.

A janela da sessão mostra a contagem, por exemplo "12 liberados · 1 com você": pedidos resolvidos sem cartão (por regra ou pela missão) e pedidos que foram para cartão.

**No Codex.** O Jarbas só liga o seu hook quando a sessão abre com a opção ligada: reabra as sessões já abertas. Na primeira vez, o próprio Codex mostra a tela "Hooks need review" e você precisa confiar no hook do Jarbas (o Jarbas nunca responde essa tela). Com o hook, os pedidos do Codex passam pelas mesmas travas, regras do projeto e nível de autonomia e viram cartão "Codex pede permissão". Sem a opção, o Codex pergunta na própria janela, como antes. No Windows, comando fora da raiz do projeto ou com sintaxe do PowerShell que o Jarbas não lê sempre pede cartão. Desligar a opção para de liberar pela missão na hora; uma sessão Codex já aberta com o hook continua mostrando cartões até ser reaberta.

**No Gemini (Antigravity, comando `agy`).** Também só com a opção ligada, em sessões abertas a partir daí. O Jarbas dá ao `agy` uma pasta própria (dentro dos dados do Jarbas) com o hook; nada é escrito no seu projeto nem na configuração do `agy`. Os pedidos passam pelas mesmas travas, regras, nível e missão, e os cartões dizem "Gemini (Antigravity) pede permissão". O hook é chamado em **toda** ferramenta do `agy`: ler, buscar e editar dentro do projeto passa pelas regras; o que o Jarbas não sabe mapear (subagentes, mandar texto a uma tarefa em andamento, busca na web, MCP, perguntas do próprio agente) vira cartão. Só a atualização da lista de passos do próprio agente não vira. Liberado pelo Jarbas, o `agy` executa sem perguntar; recusado, ele não executa. Sem resposta no cartão, ou com o Jarbas fora do ar, o `agy` segue a verificação de permissão dele, como sempre. No Windows os comandos rodam em PowerShell: fora da raiz do projeto, com sintaxe que o Jarbas não lê, ou com `%` ou `^`, sempre cartão. Depois de um comando que muda de pasta, os seguintes pedem cartão até a sessão ser reaberta. Uma sessão com o hook pode ser retomada depois que o Jarbas reinicia. Se o projeto (ou uma pasta acima dele) tem hooks próprios do `agy` (`.agents/hooks.json`), que podem aprovar ações sozinhos, a sessão abre sem o hook do Jarbas, sem aprovação por missão, e um aviso no log dela diz isso; se o arquivo aparecer com a sessão aberta, o `agy` passa a perguntar em toda ferramenta.

**No OpenCode (versão 2).** Também só com a opção ligada, em sessões abertas a partir daí. O Jarbas sobe um servidor só daquela sessão (neste computador, com senha que só existe na memória), no qual toda ferramenta pergunta, e responde "uma vez" ou "recusar"; nunca "sempre", e nada é escrito no seu projeto nem na configuração do OpenCode. Os cartões passam pelas mesmas travas, regras, nível e missão. Ler, buscar e editar dentro do projeto passa pelas regras; o que o Jarbas não sabe mapear (subagentes, pasta fora do projeto, MCP, web) vira cartão; a lista de passos e as perguntas do próprio agente passam direto. Sem resposta no cartão, a pergunta do próprio OpenCode continua na janela e você responde lá. Os cartões do OpenCode são falados como os dos outros agentes. O Jarbas confere no servidor se as regras dele foram carregadas; se não confirmar, a sessão abre como OpenCode normal, com o aviso. E se mesmo assim uma ferramenta rodar sem pedir permissão, ele interrompe o que o OpenCode estava fazendo (e de novo a cada vez), avisa na janela, registra isso no histórico de ações e não responde mais nada naquela sessão. Um comando rápido pode terminar antes da interrupção. Se o projeto tem configuração própria do OpenCode (`opencode.json`, `opencode.jsonc` ou pasta `.opencode`), ou se a sua configuração libera tudo sem perguntar, a sessão abre como OpenCode normal, com um aviso na janela. **Atenção:** o OpenCode normal, por padrão, não pede permissão para nada.

## Limites e segurança

O que o Jarbas nunca aprende, nem com o seu clique: comando destrutivo ou ilegível, comandos com ; & | < > $ aspas e outros símbolos de shell, pastas de segredo e configuração de agente (`.claude`, `.agents`, `.mcp.json`…), caminhos fora do projeto, mudança de pasta, rede que escreve (DELETE, PUT, PATCH, `git push`, `npm publish`, instalar pacotes) e programas que rodam código arbitrário (`node x.js`, `python`, `npx`, `pnpm exec`). Esses podem continuar sendo liberados à mão em Regras do projeto, por sua conta e risco. Só entram na regra ferramentas de desenvolvimento conhecidas (testes, lint, build, `git status` e parecidos), sempre o comando exato; a versão com argumentos só existe para alguns comandos e só aceita argumentos simples, e é conferida a cada uso. Liberar `pnpm test` equivale a deixar a sessão rodar os scripts de teste do projeto, que ela pode editar.

Regras de site valem só para o endereço exato (https, sem porta nem usuário); regras de ferramenta MCP valem só para o nome exato e nunca para as que apagam, escrevem, enviam ou executam. Uma regra editada à mão no banco para algo que não pode ser aprendido é ignorada. O texto do comando e o título que vêm da sessão são tratados como dados não confiáveis: aparecem como texto puro, com caracteres de controle e invisíveis mostrados como ⟨U+XXXX⟩. A auditoria guarda só códigos e contagens, nunca o comando, o texto nem o caminho; a contagem das aprovações usa uma impressão digital irreversível, não o comando.

**O que a aprovação por missão não faz.** Não aprova edição de arquivos, site nem ferramenta MCP (só comando de terminal), não lê o que o comando vai fazer por dentro e não garante que ele é seguro: um teste ou script do projeto, que a sessão pode editar, roda o que estiver escrito nele. Ligue só em projeto em que você confia.

## Perguntas frequentes

**Não aparece o botão "Sempre neste projeto".** O pedido é destrutivo, não é aprendível (veja os limites), ou o estilo é "Eu decido".

**Aprendi uma regra sem querer.** Menu → Trabalho → Projetos (aba Regras), em "Regras aprendidas", clique em Remover.

**O cartão sumiu e o Claude pediu no terminal.** O cartão vale 90 segundos, ou não havia o Jarbas aberto para responder; o prompt do terminal continua valendo e nada foi aprovado.

**"Mais automático" libera tudo?** Não. É só um estilo de aprendizado; o nível de autonomia continua o que você escolheu em Autonomia (página autonomia), e destrutivo sempre pede o botão.

**Posso dizer "sempre permite"?** Não: regra só por clique.
