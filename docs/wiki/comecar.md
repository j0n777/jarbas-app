---
id: comecar
titulo: Começar a usar o Jarbas
resumo: Por onde começar: o tutorial Primeiros passos, a tela O que pedir (exemplos), registrar um projeto, abrir uma sessão, ligar a voz e conversar com o Jarbas.
apelidos:
  - como começar
  - por onde começo
  - o que o jarbas faz
  - como usar o jarbas
  - começar a usar
  - o que pedir
  - exemplos de pedidos
  - o que posso pedir
onde: Menu → Sistema → Ajuda e tutorial (Primeiros passos); Menu → Sistema → O que pedir; Menu → Trabalho → Projetos; botão Nova sessão; Menu → Voz e autonomia → Voz
quem: [interface, voz]
cobre:
  - tela:Ilha
  - dialogo:register_project
  - dialogo:new_session
  - dialogo:commands
---

## O que é

O Jarbas é o assistente que cuida das suas sessões de agentes de programação (Claude Code, Codex, Hermes e shells), das tarefas e da memória. Você conversa com ele por voz ou por texto; ele olha e organiza as sessões usando um conjunto fechado de ferramentas. Tudo roda nesta máquina.

A parte visual fica na ilha (modo canvas) ou na barra do topo (modo sistema): contadores de sessões, o botão **Nova sessão** e o botão **Menu**, que agrupa tudo em Trabalho, Mente, Capacidades, Voz e autonomia e Sistema. Na ilha compacta o ☰ e o ＋ (Nova sessão) ficam sempre visíveis; Ctrl+Shift+M abre o Menu de qualquer lugar. O Jarbas também fica na bandeja do Windows (página modos).

## Como usar por voz

Com a voz ligada, diga "Jarbas" ou bata duas palmas e fale o pedido. A voz precisa dos motores baixados (veja a página voz). Pela voz o Jarbas nunca muda a autonomia nem libera pedido destrutivo.

## Como usar pela interface

1. Se for a primeira vez, o tutorial **Primeiros passos** abre sozinho (Boas-vindas, Contas, Sessões e Pronto); para abrir de novo: Menu → Sistema → Ajuda e tutorial (Primeiros passos) (página primeiros-passos). Ele confere as suas ferramentas, abre o terminal para você fazer login no que faltar e pergunta se o Jarbas pode conhecer as suas sessões.
2. Registre a pasta do seu código: Menu → Trabalho → Projetos → "Adicionar projeto" ("Escolher pasta…", nome, "Registrar"). O Jarbas só cria sessões em projetos registrados.
3. Abra uma sessão: botão **Nova sessão** (ou Ctrl+N), escolha projeto e tipo (Claude Code ou Shell; os outros em "Outros"), diga o que fazer se quiser e clique em "Criar sessão".
4. Para falar com ele: Menu → Voz e autonomia → Voz, marque "Voz ligada" e baixe os motores que faltam (nada é baixado sem o seu clique); o passo Voz do tutorial também faz o essencial (microfone, palavra e voz da resposta). No modo canvas também dá para digitar no dock com Ctrl+J.
5. Não sabe o que pedir? Menu → Sistema → O que pedir lista pedidos de exemplo por tema (Sessões, Tarefas e memória, Notas e skills, Computador, Música e volume, Hermes), com uma busca. **Usar** põe o texto na caixa de mensagem do Jarbas (no modo canvas) **sem enviar**, fecha a tela e deixa o cursor na caixa: você revisa e aperta Enter. No modo sistema não há caixa de texto, então **Usar** só copia o pedido para você colar numa sessão ou dizer em voz alta. Todo exemplo vem das páginas desta ajuda; Ajuda e tutorial continua sendo o lugar da explicação completa de cada recurso.
6. O cérebro do Jarbas usa o Claude Code instalado nesta máquina, com a sua assinatura; se aparecer que o Claude não está logado, rode `claude` num terminal e use /login.

## Limites e segurança

Só você, pela interface, aprova permissões de sessões e memórias, muda a autonomia, registra projetos e edita rotinas. Comandos destrutivos sempre pedem um clique. Veja as páginas autonomia, confirmacoes e privacidade.

## Perguntas frequentes

**Por onde começo?** Registrar projeto, depois Nova sessão.

**Preciso de internet ou de chave de API?** O Jarbas não usa API paga. O cérebro e as sessões Claude usam o Claude Code logado com a sua assinatura; a voz roda toda local depois que os motores são baixados.

**Onde está cada coisa?** No Menu: Trabalho (Tarefas, Sessões externas, Projetos com as abas Meus projetos e Regras), Mente (Memória, com as abas Memórias, Alma, Vault e Reflexões), Capacidades (Cérebro, Conexões, Skills, Rotinas), Voz e autonomia (Voz, Autonomia) e Sistema (Backup, Painel (HUD), Ajuda e tutorial, O que pedir, a troca de modo e Sair do Jarbas).
