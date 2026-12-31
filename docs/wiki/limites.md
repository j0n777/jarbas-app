---
id: limites
titulo: O que o Jarbas não faz (ainda)
resumo: Lista honesta do que o Jarbas não faz hoje: coisas que só você faz pela interface, o que não existe ainda e o que está só nas ideias futuras.
apelidos:
  - o que o jarbas não faz
  - limitações
  - não dá para
  - ele não consegue
  - funciona no mac
  - funciona no linux
  - dá pra usar no mac
  - funciona no macos
  - funciona no windows
  - outros idiomas
  - controlar a casa
  - quando vai ter
  - o jarbas pode fazer isso
onde: Vale para todo o app
quem: [interface, voz, cérebro]
cobre:
  - tela:Limites
  - ferramenta:jarbas_wiki
---

## O que é

Esta página diz com franqueza o que o Jarbas não faz. Antes de afirmar que um recurso não existe, confira as outras páginas; aqui estão os limites reais.

## Como usar por voz

Pela voz o Jarbas não faz: mudar a autonomia, liberar pedidos destrutivos, responder propostas de memória, registrar ou remover projetos, editar regras, criar ou editar rotinas, fazer pareamento, backup ou restauração, editar a Alma, arquivar ou apagar tarefas. Ele explica onde fica cada uma, mas não as executa.

## Como usar pela interface

Coisas que só você faz, na interface: aprovar ou recusar permissões das sessões (na janela da sessão), desfazer ou restaurar memórias, ligar ou desligar a memória automática, mudar a autonomia, registrar projetos e editar regras, criar e editar rotinas, backup e restauração, transferir (resumir) sessões externas para tarefa ou sessão nova, editar a Alma e arquivar ou apagar tarefas. Listar e continuar sessões externas também funcionam por voz.

## Limites e segurança

O que o Jarbas não faz hoje:

- **Plataformas**: o app foi feito e testado no Windows. O macOS não foi validado e lá o motor de transcrição aparece como indisponível. Não há instalador nem pacote ainda.
- **Celular**: o acesso de fora é só pela sua rede Tailscale, começa desligado e exige o computador ligado com o Jarbas aberto. O celular vê menos que o PC (nunca o terminal, as memórias, o Vault ou as chaves) e não abre sessão, não cria regra nem muda a autonomia.
- **Cérebro**: só o Claude Code (com a sua assinatura). Outros cérebros (OpenRouter, opencode) estão nas ideias futuras.
- **Aprovação por missão**: só para comandos de terminal de Claude Code, Codex, Gemini (Antigravity) e OpenCode 2; não vê o que você digita direto no terminal; não aprova nada destrutivo, de rede ou fora do projeto; usa créditos do Hermes ou a cota do Claude. Não é garantia de que o comando é seguro (página permissoes).
- **Idiomas**: a voz e a transcrição são em português do Brasil; inglês e espanhol estão só nas ideias futuras.
- **Casa**: não há integração própria com dispositivos de casa. Para controlar algo, conecte o servidor MCP do fabricante em Conexões (o Jarbas pode propor a conexão e você aprova no cartão).
- **Skills do Jarbas** (procedimentos aprendidos) e busca semântica por embeddings: ideias futuras.
- **Obsidian**: só de ida para tarefas e memória (não há sincronização de volta). O vault é lido sob demanda e o Jarbas só escreve notas novas dentro de Jarbas/; edições suas no Obsidian não viram tarefas nem memórias sozinhas.
- **Sessões externas**: continuar só funciona para Claude Code e, quando o CLI aceita, Codex; opencode e claude.ai só permitem resumir e transferir, e do opencode só aparecem as sessões gravadas pela versão 1 (a 2 guarda em outro formato, que o Jarbas ainda não lê). O índice conhece até 20 000 sessões; a tela lista as 500 mais recentes de cada origem. O Codex retoma sem levar o pedido junto (o Jarbas manda o texto depois). Uma sessão usada nos últimos 2 minutos pode estar aberta em outro terminal e não é retomada. A exportação do claude.ai é importada à mão e fica só na memória do Jarbas.
- **Contas**: abrir o terminal para fazer login só funciona no Windows; o Jarbas não consegue saber se o opencode está logado (mostra "instalado") e não faz o login por você.
- **Nomes**: o Jarbas nunca renomeia uma sessão que já existia nas outras ferramentas (só você, com um apelido guardado no Jarbas); a janela de sessão do modo sistema ainda não tem o botão de renomear.
- **Tarefas**: você não escreve notas pela interface (só o Jarbas e o sistema); arquivar e apagar não existem para o cérebro.
- **Modo sistema**: sem campo de texto para conversar; controla só as janelas do próprio Jarbas, não de outros programas.
- **Sem acesso próprio**: o Jarbas não lê arquivos, não abre terminal e não acessa a internet por conta própria; tudo passa por ferramentas fixas (sessões, tarefas, memórias, histórico e este manual).
- **Voz**: não há comando para ligar ou desligar a voz nem trocar de modo. O Jarbas só abre uma tela dele (ferramenta abrir_tela) quando precisa de um passo que só você pode dar.

## Perguntas frequentes

**Dá para usar no Mac ou no Linux?** Ainda não está validado fora do Windows.

**O Jarbas controla outros programas do meu computador?** Não. Ele cuida das sessões de agentes, tarefas e memórias do próprio app.

**Posso ligar o Jarbas à minha casa inteligente?** Se o seu sistema tiver um servidor MCP, sim: diga o endereço ou o comando e aprove o cartão de conexão (veja a página Conexões).

**Quando vai ter X?** Só existe o que está nas outras páginas; as ideias futuras não têm data.
