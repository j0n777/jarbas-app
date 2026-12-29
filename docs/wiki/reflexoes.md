---
id: reflexoes
titulo: Reflexões
resumo: Depois de um trabalho terminado o Jarbas escreve uma nota do que aprendeu, guarda memórias que você disse, cria skills próprias com desfazer e deixa um plano. Limite por dia; dá para desligar.
apelidos:
  - reflexao
  - reflexão
  - refletir agora
  - o que o jarbas aprendeu
  - aprendizados
  - proposta de skill
  - rascunho de skill
  - plano a partir da reflexão
onde: Menu → Mente → Memória (aba Reflexões)
quem: [interface]
cobre:
  - dialogo:reflections
---

## O que é

Quando uma tarefa é concluída, uma sessão sua termina depois de um bom tempo de trabalho ou uma rotina roda, o Jarbas manda um trecho curto (até 16 KB) ao seu Claude e recebe de volta uma reflexão: o que foi feito, o que funcionou, o que se repetiu e o que aprender. Isso vira uma nota em Jarbas/reflexoes no vault. O que mais sair da reflexão é roteado pelo Jarbas: as memórias sugeridas passam pela mesma conferência da memória automática (só entram se o que você mesmo escreveu no trabalho, ou disse na conversa, apoiar), um plano vira uma nota em Jarbas/outputs e uma skill nova (ou a melhoria de uma que o Jarbas mesmo criou) é instalada sozinha, com aviso "Criei a skill X — Desfazer".

## Como usar por voz

Não há comando de voz para reflexões. Elas acontecem sozinhas depois do trabalho, e você vê o resultado na tela.

## Como usar pela interface

Menu → Mente → Memória (aba Reflexões). No topo, o interruptor **Refletir depois de um trabalho terminado**; em "Avançado", os minutos mínimos de uma sessão, o máximo por dia e o modelo. **Refletir agora** pede uma reflexão de uma tarefa ou de uma sessão que você escolher: enquanto roda, a tela mostra "Refletindo… pode levar até 90 s", e no fim avisa o resultado. A lista mostra data, origem, situação e título de cada reflexão; ao escolher uma aparece o resumo, as memórias sugeridas (o que foi descartado fica em Memórias, "Histórico") e, se houve plano, **Criar tarefa a partir do plano**; os caracteres enviados e a nota gravada ficam em "Detalhes". Rascunhos que o Jarbas não instalou sozinho (limite do dia, texto com comando ou link, uma skill sua ou de fora) aparecem como "N propostas de skill", com **Abrir Skills**: lá (Menu → Capacidades → Skills), na aba Propostas, você lê o texto inteiro, instala ou descarta (página skills). Quando uma reflexão é adiada ou o Claude não está disponível, a tela diz o motivo.

## Limites e segurança

No máximo 6 reflexões por dia (você pode baixar), 120.000 caracteres enviados por dia, uma de cada vez e com 5 minutos entre uma e outra (o botão Refletir agora ignora só o intervalo). Reflexão que estourou o limite fica registrada como adiada e não tenta de novo sozinha; uma chamada que falha também não é repetida. Sem trabalho suficiente (menos de 600 caracteres), a reflexão é ignorada. Uma reflexão de tarefa, sessão ou rotina lê texto de sessões, que é dado não confiável: por isso uma memória sugerida por ela só entra se a conferência achar apoio no que você mesmo escreveu (as suas notas na tarefa, o pedido da rotina, as suas falas na conversa); a saída das sessões nunca conta como evidência. Com a memória automática desligada, ela só propõe e espera o seu clique. As skills que o Jarbas cria sozinho (no máximo 3 por dia) passam pelas mesmas regras de formato de uma skill instalada pela tela: só o corpo vem do modelo, o cabeçalho é montado pelo programa, sem comandos de shell, scripts, links, referências a arquivos nem uso automático pelo agente; um texto com comando ou link nunca entra sozinho. Skill que você instalou, que veio do GitHub ou do Hermes nunca é alterada sozinha. A tarefa criada a partir de um plano fica marcada com ⚠ porque nasceu de texto de um modelo. Segredos são removidos, e o texto do modelo aparece sempre como texto puro. Dá para desligar tudo no interruptor desta aba.

## Perguntas frequentes

**A reflexão grava memória sem eu aprovar?** Só se a conferência achar apoio no que você mesmo disse ou escreveu; senão a memória é descartada e fica em Memórias, "Histórico", para você restaurar se quiser. Toda memória guardada tem desfazer.

**Quanto isso gasta?** Uma chamada curta ao seu Claude por reflexão, no modelo mais barato que a sua conta aceita (configurável em "Avançado"), com limite de 6 por dia.

**A reflexão não aconteceu.** Veja o motivo na lista: pode ser o limite do dia, o intervalo de 5 minutos, pouco conteúdo, a reflexão desligada ou o Claude indisponível.
