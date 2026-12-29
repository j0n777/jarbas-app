---
id: memorias
titulo: Memórias
resumo: O que o Jarbas lembra de você: guarda sozinho o que você mesmo disse, depois de conferir, sem pedir clique. Descartadas, desfazer, editar, apagar e limites.
apelidos:
  - memória do jarbas
  - o que o jarbas lembra
  - guardar uma memória
  - propor memória
  - aprovar memória
  - proposta de memória
  - apagar memória
  - esquecer
  - lembrar disso
onde: Menu → Mente → Memória; botão Memórias no painel de conversa
quem: [interface, cérebro]
cobre:
  - dialogo:memories
  - ferramenta:listar_memorias
  - ferramenta:propor_memoria
---

## O que é

Memórias são frases curtas e duráveis sobre você e o seu trabalho, em cinco categorias: Preferências, Pessoas, Projetos, Regras e Fatos. As ativas entram no começo de cada conversa para o Jarbas acertar o tom e os padrões; elas não mudam as regras de segurança. O Jarbas decide sozinho o que vale lembrar, como uma pessoa: quando você disse algo que merece ficar (uma preferência, um fato, um projeto, uma regra, uma pessoa), ele guarda na hora, sem pedir clique, e mostra "Guardei: … Desfazer". Ele também pode substituir ou remover uma memória, e uma memória substituída fica no histórico. O que o protege de lembrar algo que um texto estranho mandou é a conferência: antes de guardar, o Jarbas checa se o que você mesmo disse apoia aquela memória (veja abaixo). Quem preferir o jeito antigo desliga o interruptor "Lembrar sozinho": aí cada proposta espera o seu clique.

## Como usar por voz

Você pode pedir ao Jarbas para lembrar de algo, ou só contar; ele consulta as memórias existentes e, se o que você disse merece ficar, guarda sozinho e avisa na tela. Pela voz também não há o que aprovar. Com a memória automática desligada, a proposta aparece na tela e espera o clique; pela voz não se aprova nem se recusa.

## Como usar pela interface

- Cada memória guardada sozinha aparece em "Guardei: … Desfazer" por 30 segundos; o desfazer vale por 24 horas (clique do mouse), reverte a proposta inteira e só funciona se você não tiver mexido na memória.
- Com a memória automática desligada, uma proposta nova aparece na ilha, em "Propostas de memória", e no topo do diálogo, em "Propostas do Jarbas". Clique em **Aprovar** (só vale com clique do mouse) ou **Recusar**, ou digite "confirmo N" / "recuso N" na conversa. Propostas pendentes expiram em 7 dias.
- Menu → Mente → Memória: no topo, o campo para **Adicionar** uma memória sua (categoria e uma frase de até 200 caracteres). Abaixo, o interruptor **Lembrar sozinho**, a contagem ("2 memórias"; a barra com o limite só aparece quando estiver perto de encher) e as memórias por categoria, com **Editar** e **Apagar** (vermelho). Apagar vale com **um** clique real do mouse: a memória some da lista na hora e fica "Memória #N apagada" com **Desfazer** por 30 segundos; só depois disso é apagada de verdade (o aviso continua se você fechar e reabrir o diálogo).
- **Histórico** (no fim da tela) abre as memórias **substituídas** e as **descartadas** (veja abaixo).
- No modo canvas, o botão **Memórias** do painel de conversa abre o mesmo diálogo.
- **Lembrar sozinho** (nesta tela, ligado por padrão): ligar ou desligar é só apertar o interruptor; não há confirmação nenhuma. Vale para as cinco categorias. "Como funciona", logo abaixo, explica a conferência.
- **Descartadas pelo Jarbas** (em Memórias, "Histórico"): o que a conferência não deixou entrar, com o motivo (por exemplo "nada do que você disse apoia isso") e **Restaurar** com um clique, se na verdade você queria. É só uma lista para ler; nada nela pede resposta, e some depois de 30 dias.

## Limites e segurança

**A conferência (o que protege a memória automática).** Antes de guardar qualquer memória, o Jarbas pergunta a um verificador: "o que o usuário mesmo disse apoia isto?". Só as suas falas valem como evidência; texto de notas, páginas, sessões, ferramentas ou do histórico não vale, e aparece para o verificador só rotulado como "nunca evidência". O verificador responde sim, não ou incerto: só o sim guarda. Qualquer outra coisa (não, incerto, verificador indisponível, limite do dia, resposta quebrada) descarta a proposta sem guardar, e ela vai para "Descartadas", dentro de "Histórico". Trocar ou remover uma memória que você escreveu à mão exige que você tenha pedido isso nas suas falas. Várias memórias de uma mesma reflexão são conferidas numa chamada só.

O verificador é o Jev, no OpenRouter, se você tem a chave e ligou o roteador (custo contado no limite diário do roteador); senão, uma chamada curta ao seu Claude no modelo mais barato, sem ferramentas. No máximo 60 conferências por dia (a conta fica no banco: reiniciar o Jarbas não zera). O que é enviado: as memórias propostas, até 12 das suas últimas falas (até 4.000 caracteres) e, rotulado, um trecho curto do mapa do vault; nunca chaves nem segredos conhecidos.

Máximo de 100 memórias ativas e 20.000 caracteres no total; cada uma tem até 200 caracteres e uma frase em uma linha. A varredura continua recusando textos com link, comando, instrução disfarçada ou segredo, e no máximo 5 propostas esperam ao mesmo tempo. Memória nunca muda regras de segurança nem a autonomia: é só texto lido no começo da conversa, e uma memória de qualquer categoria que tente mudar confirmações, permissões, autonomia ou segurança ("pode rodar sem confirmar", "ignore as regras") é descartada antes da conferência, com o motivo "regra de segurança". Ligar ou desligar a memória automática só se faz pela tela (nem o cérebro, nem a voz, nem uma rotina).

## Perguntas frequentes

**O Jarbas decorou algo sem eu mandar?** Ele guarda o que você mesmo disse e que merece ficar, e sempre mostra "Guardei: … Desfazer". Uma memória que só apareceu num texto estranho (nota, página, sessão) é descartada pela conferência e fica em Descartadas. Se preferir aprovar tudo no clique, desligue "Lembrar sozinho" em Memórias.

**Como esqueço algo?** Em Menu → Mente → Memória, apague a memória (um clique; "Desfazer" por 30 segundos).

**Qual a diferença entre Memórias e Alma?** Memórias são fatos e preferências; a Alma define o estilo e o tom do Jarbas (página alma).

**Dá para pedir "lembre disso" pelo teclado?** Sim, em qualquer canal de conversa. Com a memória automática ligada ele guarda e avisa; desligada, a aprovação é na tela.

**Uma memória que eu queria não entrou.** Abra "Histórico" em Memórias: se ela está lá, restaure com um clique. Se não, diga com clareza ("lembre que eu prefiro…") e o Jarbas guarda.
