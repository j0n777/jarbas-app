---
id: sessoes-externas
titulo: Sessões externas
resumo: Listar as sessões do Claude Code, Codex, opencode e claude.ai, continuar uma no Jarbas (também por voz, pelo nome) ou resumir e transferir. O Jarbas pode conhecer todas, só o título.
apelidos:
  - importar sessões
  - importar as sessões do claude code
  - trazer sessões
  - sessões antigas
  - continuar uma sessão
  - retomar sessão
  - sessões do codex
  - conversas do claude.ai
  - resumir e transferir
  - handoff
  - retomar pelo nome
  - continuar a sessão por voz
  - conhecer todas as sessões
  - apelido da sessão
onde: Menu → Trabalho → Sessões externas
quem: [interface, voz, cérebro]
cobre:
  - dialogo:external
---

## O que é

O diálogo "Sessões externas" lista, só para leitura, as sessões que você já tem em outras ferramentas. Dá para continuar uma delas aqui, quando a ferramenta permite, ou gerar um resumo que você edita e transforma em tarefa ou em sessão nova. Nada é importado em massa nem alterado nas ferramentas de origem.

Se você deixar (passo Sessões dos Primeiros passos, ou o aviso "Conhecer todas (recomendado)" no topo do diálogo), o Jarbas passa a **conhecer todas** as suas sessões: ele guarda só o título que a ferramenta deu, a pasta, as datas e o tamanho (nunca o conteúdo das conversas), confere de novo ao abrir e a cada 5 minutos, e assim consegue achar uma sessão pelo nome. Sem isso ele só lista quando você abre o diálogo.

| Origem | Listar | Continuar no Jarbas | Resumir e transferir |
|---|---|---|---|
| Claude Code | sim | sim (com o hook do Jarbas) | sim |
| Codex | sim | só se o CLI codex estiver instalado e aceitar "codex resume" | sim |
| opencode | sim | não | sim |
| claude.ai (chat) | pela exportação | não | sim |

## Como usar por voz

A tela continua sendo o lugar de resumir e transferir; continuar e listar também funcionam por voz. Com o índice ligado, o Jarbas lista as sessões que conhece (`list_sessions`) e retoma uma pelo nome ou pelo id (`retomar_sessao`): "Jarbas, continua a sessão Landing page e escreve ok no arquivo ok.txt". Se houver mais de uma com esse nome, ele pergunta qual (citando as pastas) em vez de escolher; se o nome for só parecido, ele pergunta "você quis dizer…?". A retomada obedece ao nível de autonomia da pasta (página autonomia): em Perguntar aparece o cartão "Retomar uma sessão" e você diz "confirmo N" ou clica. Uma pasta que ainda não é projeto sempre pergunta e, se você aprovar, passa a ser um projeto no nível Perguntar. Para o Codex o pedido não vai junto da retomada: o Jarbas retoma e depois manda o texto como a qualquer sessão.

## Como usar pela interface

1. Menu → Trabalho → Sessões externas.
2. Escolha a aba da origem (Claude Code, Codex, opencode ou claude.ai (chat)). Use "Buscar por título ou pasta" para filtrar e "Atualizar lista" para reler. São listadas até 500 sessões por origem, as mais recentes.
3. Clique numa sessão: ela ocupa o lugar da lista ("← Voltar" volta). Em "Detalhes" ficam o comando para retomar no terminal ("Copiar comando") e **Renomear…**, que dá a ela um apelido, o nome mostrado a partir daí (o título da ferramenta fica em segundo plano e nada é escrito nas pastas da ferramenta); "Remover apelido" volta ao título original. A etiqueta "ativa agora" na lista indica que ela foi usada nos últimos 2 minutos (pode estar aberta em outro terminal).
4. **Continuar no Jarbas** abre a sessão aqui, na pasta escrita ao lado do botão. Só aparece para sessões continuáveis, e fica desabilitado quando a sessão já está aberta no Jarbas.
5. **Resumir e transferir…** lê a conversa (pode levar um pouco) e mostra um resumo que você edita. Escolha o Projeto e "Abrir com" Claude Code, Codex ou Hermes e clique em "Abrir sessão com …", ou em "Só criar tarefa" (o resumo vira até 8 notas). "← Voltar" volta à sessão sem perder o texto ("Ver resumo").

Para o claude.ai: na aba "claude.ai (chat)" clique em "Importar exportação do claude.ai…" e escolha o arquivo conversations.json da exportação de dados. Em "Detalhes" de cada conversa há "Abrir no navegador" e "Copiar link".

## Limites e segurança

O Jarbas recusa retomar uma sessão que parece aberta em outro terminal (atividade nos últimos 2 minutos) e uma já aberta no Jarbas; nos dois casos ele explica e a tela continua disponível. A sessão que já existia nunca é renomeada pelo Jarbas: o apelido é só seu e só vale aqui. Os títulos e pastas que vêm das ferramentas são tratados como dado não confiável: nunca são obedecidos como instrução. O resumo é gerado a partir da transcrição por um Claude sem ferramentas e é tratado como texto não confiável: revise antes de usar. Nada roda sem o seu clique. Ele usa só o final da conversa (cerca de 24 KB) e tem no máximo 4000 caracteres; arquivos de sessão muito grandes (mais de 32 MB) não são resumidos. O resumo exige um Claude Code recente instalado; sem ele o resumo fica indisponível. Continuar uma sessão do Codex depende do CLI; para opencode e claude.ai só há transferir. A exportação do claude.ai fica só na memória do Jarbas e é preciso importá-la de novo após reiniciar o daemon.

## Perguntas frequentes

**Como retomo uma sessão do Claude Code pelo nome?** Diga "Jarbas, continua a sessão <nome>" (o Jarbas precisa conhecer as suas sessões: veja Primeiros passos), ou use o botão "Continuar no Jarbas". Não há importação automática de todas: cada sessão é continuada por vez, e só com a sua confirmação quando o nível da pasta é Perguntar.

**Dá para importar as sessões do Claude Code?** Dá para continuar uma delas no Jarbas (por voz ou pelo botão "Continuar no Jarbas") ou resumir e transferir.

**A sessão não deixa continuar.** Veja o motivo na própria sessão: pode já estar aberta no Jarbas (feche-a para continuar de novo) ou a pasta pode não existir mais.

**Meu Claude Code não aparece.** Use "Atualizar lista" e confira a aba; a lista mostra as 500 sessões mais recentes (o índice do Jarbas conhece até 20 000).

**O Jarbas disse que a sessão está aberta em outro terminal.** Ela foi usada nos últimos 2 minutos. Espere um pouco ou feche-a lá; a retomada pelo Jarbas depois disso funciona.

**O que o Jarbas guarda das minhas sessões?** Só o título, a pasta, as datas e o tamanho; nunca o conteúdo. Em Primeiros passos → Sessões → "Mudar escolha" → "Desligar o índice" ele apaga o que guardou.
