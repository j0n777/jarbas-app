---
id: autonomia
titulo: Autonomia
resumo: O nível de liberdade do Jarbas (Planejar, Perguntar, Automático, Autônomo total), global ou por projeto. Só você muda, pela interface, nunca por voz.
apelidos:
  - mudar a autonomia
  - nível de autonomia
  - autônomo total
  - modo automático
  - perguntar
  - planejar
  - liberar o jarbas
  - jarbas sem perguntar
  - permissões do jarbas
  - autonomia por projeto
onde: Menu → Voz e autonomia → Autonomia
quem: [interface]
cobre:
  - dialogo:autonomy
  - tela:Chip de autonomia
---

## O que é

A autonomia decide quanto o Jarbas pode fazer sem pedir a sua confirmação. Existem quatro níveis, em ordem crescente:

- **Planejar**: só lê, anota (tarefas, notas, memórias) e abre programas e links; não cria, comanda nem para sessões, não roda comandos e não manda nada a outros agentes.
- **Perguntar**: cada comando pede o seu OK, menos os que você liberou nas Regras do projeto.
- **Automático** (o padrão): consulta o computador e manda pedidos a agentes sozinho, e roda sem perguntar os comandos liberados nas Regras do projeto; pergunta antes de mudar algo no computador, parar uma sessão sua ou rodar um comando não liberado.
- **Autônomo total**: tudo roda sem perguntar, exceto destrutivos, ilegíveis e as travas fixas.

Ao retomar uma sessão que você já tem (por voz, pelo nome), o Jarbas obedece ao nível da pasta dela: Planejar recusa; Perguntar pede o cartão "Retomar uma sessão" (e "confirmo N"); Automático e Autônomo total liberam sozinhos quando a pasta é um projeto registrado. Uma pasta que ainda não é projeto sempre pergunta e, se você aprovar, é registrada como projeto no nível Perguntar.

No mesmo diálogo, cada projeto tem o interruptor **Missão** (aprovação por missão, desligado por padrão): comandos inofensivos que batem com o que você pediu à sessão rodam sem cartão, e você escolhe quem confere (Hermes ou Claude). Não é um nível e não muda o que o destrutivo exige; no Planejar fica parado. Detalhes na página permissoes.

Há um padrão global e, opcionalmente, um nível por projeto. Sessões abertas numa subpasta de um projeto seguem o nível mais restritivo entre o do projeto e o padrão global; sessões fora de qualquer projeto registrado nunca passam de Perguntar.

## Como usar por voz

Não dá para mudar a autonomia por voz, nem pedir ao Jarbas que a mude: ele não tem como. Se alguém pedir "coloca no autônomo total", ele recusa e explica que a autonomia é escolhida por você no Menu. Uma rotina só consegue baixar a autonomia, nunca subir.

## Como usar pela interface

Menu → Voz e autonomia → Autonomia abre o diálogo:

- "Padrão global": um cartão por nível, com o que ele faz; o nível em uso fica destacado e um clique em outro cartão o aplica.
- Logo abaixo, a frase que vale sempre: comandos destrutivos ou ilegíveis pedem o seu OK em qualquer nível.
- Uma linha por projeto registrado, com "Seguir o padrão (…)" ou um nível próprio.
- "Ver todas as travas" abre a lista completa do que o nível nunca libera.
- Ao escolher **Autônomo total**, o aviso de risco aparece no lugar dos cartões; é preciso clicar em **Liberar mesmo assim** (só vale com clique do mouse) e o Jarbas ainda pede uma confirmação do sistema.

A ilha e o dock mostram o chip "⚙ Nível" sempre que o padrão não é Automático ou algum projeto tem nível próprio; um projeto acima do padrão aparece como "⚠ N em Autônomo total" ou "⚠ N projeto acima".

## Limites e segurança

Em qualquer nível: comandos destrutivos ou ilegíveis sempre pedem confirmação; caminhos fora do projeto, segredos e configurações de agentes sempre pedem confirmação (abaixo de Autônomo total, exceto comandos que você liberou nas Regras do projeto); a memória que o Jarbas guarda sozinho só entra se o que você mesmo disse a apoia, e dá para desfazer por 24 h (desligada em Menu → Mente → Memória, cada memória espera o seu clique); o nível só muda por esse diálogo. No Autônomo total o Jarbas envia comandos aos shells e agentes sem perguntar, as sessões do Claude rodam comandos de shell, buscas e acessos à web sem perguntar, e o Jarbas para sem perguntar até as sessões que você criou. Um comando que parece inofensivo ainda pode causar estrago (scripts do próprio projeto, downloads): use só em projetos em que você confia. Toda ação liberada pelo nível é registrada na auditoria.

## Perguntas frequentes

**Posso pedir por voz para aumentar a autonomia?** Não. Só pelo Menu → Voz e autonomia → Autonomia, com clique.

**Qual o nível padrão?** Automático, até você escolher outra coisa. O passo "Estilo de uso" dos Primeiros passos pergunta "Quanto posso fazer sozinho nos seus projetos?" e, no Seguir, põe o padrão em **Automático (recomendado)** ou em **Perguntar sempre**; "Autônomo total" nunca é oferecido ali.

**O "Estilo de uso" muda a autonomia?** Nos Primeiros passos, sim, e só pelo seu clique em Seguir: Perguntar sempre ou Automático (nunca Autônomo total). O estilo de aprendizado dos cartões de permissão do Claude Code (página permissoes) acompanha a escolha e pode ser trocado em Projetos → Regras; ele sozinho não muda o nível, que continua sendo o daqui.

**Como baixo a autonomia?** No mesmo diálogo, escolhendo um nível menor; baixar não pede o aviso de risco.

**Por que o chip de autonomia sumiu?** Ele só aparece quando o nível não é o padrão (Automático) ou algum projeto tem nível próprio; o diálogo continua em Menu → Voz e autonomia → Autonomia.
