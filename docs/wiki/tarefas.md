---
id: tarefas
titulo: Tarefas
resumo: Organizar o trabalho em tarefas com status, cartão de retomada e notas; o Jarbas cria e atualiza, só você arquiva e apaga. Exporta para o Obsidian.
apelidos:
  - lista de tarefas
  - criar tarefa
  - nova tarefa
  - cartão de retomada
  - arquivar tarefa
  - apagar tarefa
  - tarefa parada
  - exportar para o obsidian
  - obsidian
  - tarefa em foco
onde: Menu → Trabalho → Tarefas
quem: [interface, voz, cérebro]
cobre:
  - dialogo:tasks
  - ferramenta:criar_tarefa
  - ferramenta:atualizar_tarefa
  - ferramenta:ligar_sessao
  - ferramenta:listar_tarefas
  - ferramenta:ver_tarefa
  - ferramenta:focar_tarefa
---

## O que é

Uma tarefa agrupa o que você está fazendo: título, status, projeto e branch, um resumo de uma linha, um cartão de retomada, notas e as sessões ligadas. O cartão tem quatro campos: Objetivo, Decisões, Progresso e Próximos passos. Os status são a fazer, em andamento, em espera, concluída e cancelada.

Na ilha aparece a etiqueta "● N tarefas · M aguardando" e a lista de tarefas abertas. Uma tarefa em andamento sem atividade há 14 dias é arquivada sozinha, sem pergunta: a ilha mostra o aviso "Arquivei “X” (parada há N dias)" com o botão **Desfazer** (desarquivar também conta como atividade, então ela não volta a ser arquivada de imediato). Só tarefas em andamento são arquivadas assim; as demais ficam como estão.

## Como usar por voz

Peça ao Jarbas para criar uma tarefa, atualizar o status, o resumo, o cartão ou uma nota, ligar uma sessão a ela, listar as tarefas ou mostrar uma. Também dá para pedir para focar uma tarefa: as próximas mensagens da conversa ficam ligadas a ela, até a conversa recomeçar. Arquivar, desarquivar e apagar tarefa o Jarbas não faz.

## Como usar pela interface

Menu → Trabalho → Tarefas ou clique na etiqueta de tarefas da ilha.

- Lista: campo "Nova tarefa", escolha de projeto ("sem projeto") e botão **Criar** (liga quando há um título). As tarefas aparecem em **Em andamento**, **A fazer** e **Em espera**; concluídas e canceladas ficam recolhidas em "Encerradas". Clique na linha para abrir; a etiqueta "rodando" ou "aguardando você" mostra o que as sessões dela estão fazendo. "Mostrar arquivadas" lista as arquivadas, com **Desarquivar**.
- Cartão de uma tarefa ("← Todas"): título (**Renomear** aparece quando você muda o texto; Enter também vale), seletor de Status, cartão, Sessões (cada uma com o estado, **Ver sessão**, que traz a janela dela para a frente (no modo sistema, só enquanto a sessão está viva), e **Desligar**), Notas, e os botões **Apagar tarefa** e **Arquivar**. Apagar vale com **um** clique real do mouse (teclado e clique duplo não apagam): a tarefa some da lista na hora e aparece "Tarefa “X” apagada" com **Desfazer** por 30 segundos; só depois disso ela é apagada de verdade (notas e vínculos somem; as sessões continuam). Se você fechar o diálogo, o aviso continua valendo ao reabri-lo; se fechar o app antes dos 30 segundos, a tarefa fica.
- **Exportar para o Obsidian…** escolhe uma pasta e grava notas da tarefa e um canvas dentro de uma subpasta "Jarbas"; nunca apaga nem sobrescreve arquivos que não sejam do Jarbas. É só de ida: mudanças feitas no Obsidian não voltam. Ao concluir uma tarefa o Jarbas pode fazer uma reflexão sobre ela (página reflexoes), e o vault inteiro é outra coisa (página vault).
- No modo canvas, as sessões ligadas a uma tarefa ficam numa moldura; arrastar uma janela para dentro ou para fora da moldura pergunta "Ligar à tarefa …?" ou "Desligar da tarefa …?".

## Limites e segurança

Limites: título até 120 caracteres, no máximo 50 tarefas ativas (concluídas e canceladas não contam), resumo até 200, cada campo do cartão até 400 e 1.200 no total, nota até 500. O usuário não escreve notas pela interface: as notas vêm do Jarbas e do sistema. Textos de tarefas escritos pelo cérebro são tratados como dados não confiáveis e marcados com ⚠ quando vieram de uma conversa que leu conteúdo não confiável. O Jarbas só vincula sessões a tarefas, nunca arquiva nem apaga.

## Perguntas frequentes

**Como arquivo uma tarefa?** No cartão da tarefa, botão Arquivar. Uma tarefa em andamento parada há 14 dias é arquivada sozinha, com "Desfazer" no aviso da ilha. Desarquivar é em "Mostrar arquivadas".

**O Jarbas pode apagar tarefas?** Não, só você.

**Quantas tarefas posso ter?** Até 50 ativas.

**Posso ver as tarefas no Obsidian?** Sim, pela exportação; ela só vai do Jarbas para o Obsidian.
