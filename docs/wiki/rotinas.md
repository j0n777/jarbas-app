---
id: rotinas
titulo: Rotinas
resumo: Automatizações que ligam um gatilho (frase, três palmas, horário ou abertura do app) a ações do Jarbas, como falar, tocar música, abrir sites ou ler notícias. Inclui o Modo Jarvis.
apelidos:
  - três palmas
  - bater três palmas
  - bom dia jarbas
  - bom dia
  - boa tarde
  - boa noite
  - rotinas prontas
  - balanço do dia
  - escolher a música
  - cotação do dólar
  - resumo do dia
  - briefing
  - rotina da manhã
  - criar rotina
  - automação por voz
  - horário diário
  - ao abrir o app
  - rotina de frase
  - a cada N minutos
  - intervalo
  - monitor
  - vigiar uma página
  - avisar quando mudar
  - novo monitor
  - modo jarvis
  - tocar música ao bater palmas
  - abrir sites de manhã
  - ler notícias
  - parar a rotina
  - o que o jarbas disse
onde: Menu → Capacidades → Rotinas
quem: [interface, voz]
cobre:
  - dialogo:routines
---

## O que é

Uma rotina liga um gatilho a uma lista de ações do próprio Jarbas. Gatilhos: uma frase dita depois da ativação, três palmas, um horário todo dia, um intervalo (a cada N minutos, de 5 a 1440, com o app aberto), o início do app ou a **chegada** (quando a câmera, ligada em Voz → Câmera, vê você de volta depois de pelo menos N horas fora, de 1 a 48, padrão 4; no máximo uma vez por dia; página visao). Ações, executadas em ordem: falar, resumo do dia, abrir sessão do projeto, trazer tarefa à frente, baixar a autonomia, voz (ligar, desligar, silenciar ou reativar o microfone), conversa nova, mandar texto ao Jarbas, **cumprimentar pelo nome**, **balanço** (o que terminou e o que espera), **tocar música no Spotify**, **abrir sites** e **ler notícias e mercado** (veja abaixo) e **rodar skill** (abre uma sessão do Claude Code num projeto registrado e roda uma skill instalada, com um pedido opcional de uma linha; a rotina não espera a skill terminar e guarda só o nome da skill, então atualizar a skill pelo clique vale para a rotina; se a skill foi removida, desligada ou alterada, a rotina para ali). Se uma ação falhar, a rotina para ali.

**Rotinas prontas: bom dia, boa tarde e boa noite.** Na tela Rotinas, em **Prontas**, há três rotinas, cada uma com um botão **Adicionar**. Ela entra desligada e já abre no editor, para você conferir, ligar e salvar.

- **Bom dia:** 15 segundos de "Here Comes the Sun", o cumprimento com o seu nome, os sites Jornal Bitcoin e EndTimes abertos, duas manchetes de cada um, Bitcoin, medo e ganância, o dólar e o resumo do dia.
- **Boa tarde:** 8 segundos de "Aquarela", o cumprimento, o mercado agora, o que está esperando você (pedidos e sessões) e as sessões que terminaram hoje.
- **Boa noite:** 20 segundos de "What a Wonderful World", o cumprimento, o fechamento do mercado, o balanço (tarefas concluídas hoje, o que ainda roda, o que fica para amanhã) e as manchetes. Não abre site.

Uma rotina sua nunca é trocada nem apagada por elas. Se uma já usa a mesma frase (por exemplo a antiga de exemplo "Bom dia, Jarbas"), o cartão diz qual é; dá para adicionar com outra frase, ou mudar a sua. Apagou uma pronta? O botão **Adicionar** volta.

**Balanço** (ação). Composto pelo app a partir das listas de tarefas e sessões, nunca pelo cérebro. *O que espera você e o que terminou hoje* diz os pedidos e sessões aguardando e as sessões que terminaram (ou pararam com erro) hoje. *Balanço do dia* diz as tarefas concluídas hoje, o que ainda roda e o que fica para amanhã.

**Dólar.** A fonte **Dólar (Banco Central)** lê a cotação PTAX de venda no serviço de dados abertos do Banco Central (olinda.bcb.gov.br), sem chave, e diz o dia da cotação (o mais recente publicado, que pode não ser hoje) e a variação sobre a anterior. O Ibovespa fica de fora: não achei uma fonte oficial gratuita e sem chave.

**Monitor.** Uma rotina de intervalo com a ação "rodar skill" e a skill monitor vigia uma coisa (uma página, a saída de um comando de leitura, uma pasta, os pull requests de um repositório). A cada rodada a sessão compara com o que viu da última vez, guardado na pasta .jarbas-monitor do projeto escolhido (por padrão DocumentosJarbasMonitores, já registrada), e termina com uma única linha: sem mudança, ou um resumo curto do que mudou. O Jarbas fecha a sessão, não diz nada quando não mudou e, quando mudou, fala o resumo (se a voz estiver ligada) e escreve uma linha no chat. Se o monitor não terminar em 10 minutos ou terminar sem resultado claro, ele avisa também. A primeira rodada só guarda o retrato inicial. O botão **Criar monitor** abre "Novo monitor", que pergunta o que vigiar, de quanto em quanto tempo e em qual projeto e já cria a rotina ligada. O texto do aviso vem da página vigiada: é dado, nunca ordem.

**As quatro ações do Modo Jarvis.** *Cumprimentar pelo nome* diz "Bom dia", "Boa tarde" ou "Boa noite" pela hora, com o nome que você deu na Alma (sem nome, só a saudação); o resumo do dia que vem depois não cumprimenta de novo. *Tocar música no Spotify* toca uma faixa por 5 a 25 segundos e pausa; você escolhe de três jeitos: **Escolher da lista** (clássicos em rock, MPB, sertanejo raiz, gauchesca, trilhas e calmas), **Buscar pelo nome** (o Jarbas pergunta ao Spotify instalado e mostra até 6 resultados; o app precisa estar aberto) ou **Colar link** da faixa (ou o código dela). Em todos, o Jarbas guarda só os 22 caracteres do código. Sem o Spotify, a rotina segue sem a música. *Abrir sites* abre de 1 a 5 endereços no navegador padrão; só https. *Ler notícias e mercado* lê, direto do seu PC, as manchetes do Jornal Bitcoin (de 1 a 5 de cada fonte) e os números do GasNow (Bitcoin e medo e ganância); uma fonte que não responde fica de fora e a rotina segue. A fonte **EndTimes (mundo agora)**, desmarcada por padrão, lê as manchetes do momento do endtimes.live (do criador do Jarbas; os títulos vêm no idioma da fonte, muitas vezes em inglês) e o índice ômega de 1 a 5; o app só busca isso quando a rotina pede, e nada sobre você é enviado.

**Modo Jarvis.** Uma rotina pronta: três palmas, "Back in Black" no Spotify por 15 segundos, o cumprimento com o seu nome, os três sites (End Times, Jornal Bitcoin e GasNow, que são do criador do Jarbas) abertos no navegador, duas manchetes de cada fonte, Bitcoin e medo e ganância, e o resumo das tarefas do dia. Ela nunca vem ligada: o passo "Modo Jarvis" dos Primeiros passos (página primeiros-passos) ou o botão **Criar Modo Jarvis**, na tela Rotinas, cria a rotina desligada e já a abre no editor, para você conferir e ligar. Se as três palmas já são de outra rotina, o Modo Jarvis começa pela frase "modo jarvis" (dita depois de "Jarbas"); só a rotina de exemplo "Três palmas" sem nenhuma mudança é trocada por ele, qualquer outra nunca é apagada. Dá para trocar a música, os sites e as fontes em Editar.

O resumo do dia é montado pelo app com as tarefas ativas, os pedidos aguardando, as sessões abertas e a autonomia global.

## Como usar por voz

Para disparar uma rotina de frase, ative o Jarbas (palavra ou duas palmas) e diga a frase da rotina, inteira, por exemplo "bom dia"; acentos e pontuação não importam, e o nome do Jarbas é opcional ("bom dia", "Jarbas, bom dia" e "bom dia, Jarbas" valem o mesmo). A frase é comparada antes dos comandos locais e do cérebro, e o turno termina ali. As três palmas disparam a rotina com esse gatilho sem passar pela escuta. Não há comando de voz para criar ou editar rotinas.

## Como usar pela interface

Menu → Capacidades → Rotinas (ou o botão "Rotinas…" do diálogo Voz). No alto há **Nova rotina** e, como pontos de partida que também criam uma rotina, **Criar monitor** e **Criar Modo Jarvis**. Cada rotina aparece num cartão com o interruptor "Ligada", o que a dispara ("Quando"), o que ela faz ("Faz"), a última e a próxima execução e os botões **Executar agora**, **Editar** e **Apagar** (separado). Apagar vale com **um** clique real do mouse: a rotina some da lista na hora e aparece "Rotina “X” apagada" com **Desfazer** por 30 segundos; só depois disso ela é apagada de verdade (até lá ela ainda pode disparar). **Nova rotina** abre o editor: Nome, o interruptor **Ligada** (já ligado numa rotina nova; desligue para só guardar), Gatilho, os campos do gatilho (Frase; Hora e Minuto), um cartão por ação e **Adicionar ação**, depois **Salvar**. Uma música com link que não é de uma faixa do Spotify, um site que não começa com https:// ou nenhuma fonte de notícias marcada são recusados ao Salvar, com a mensagem dizendo o quê.

Enquanto uma rotina roda aparece "rodando: ‹nome›" com o botão **Parar**, que para a rotina na hora (a música pausa e a fala é cortada). Embaixo, "O que o Jarbas disse" lista as falas da última rotina, uma por linha, mesmo com a voz desligada; é texto puro e só fica na memória.

## Limites e segurança

No máximo 20 rotinas, 8 ações por rotina, pedido de "rodar skill" de até 200 caracteres em uma linha (sem aspas, % ou !), nome de até 60 caracteres, frase de até 5 palavras, texto de "falar" até 200 e de "mandar texto ao Jarbas" até 500. Só uma rotina pode usar três palmas e só uma roda ao abrir o app; as frases não podem se repetir (nem diferir só pelo nome "Jarbas") nem ser comandos da voz (parar, cancela, repete, confirmo…). Uma rotina roda uma de cada vez, em no máximo 60 segundos (o monitor só dispara a sessão; ela segue em segundo plano). Rotina de intervalo roda no máximo 48 vezes por dia; depois de uma pausa longa (suspensão, app fechado) roda uma vez só e o relógio recomeça, sem juntar as rodadas perdidas; só um monitor roda de cada vez (uma segunda rodada que chega no meio é pulada e fica no registro). O horário diário não recupera execuções perdidas com o app fechado, só dispara se o app abrir até 10 minutos depois. Rotina só desce a autonomia, nunca sobe; nunca confirma nem recusa pedidos; "mandar texto ao Jarbas" vale como um pedido falado (destrutivo continua exigindo clique). "Rodar skill" não muda a autonomia: a sessão que ela abre segue o nível do projeto e pede as mesmas confirmações. Não existe gatilho por evento além da chegada pela câmera (frase, três palmas, horário, intervalo, abertura do app e chegada). Só esta tela cria ou muda rotinas: nem o cérebro nem a voz. Na busca por música, só o texto digitado vai ao programa do Spotify, como um argumento (sem terminal), com no máximo 80 caracteres, sem caracteres de controle e sem começar com "-"; ele não é guardado nem registrado, e a busca não abre nem toca nada. Depois que uma rotina que fala com o Jarbas termina, ele pode fazer uma reflexão curta sobre ela (página reflexoes).

## Perguntas frequentes

**Como faço o Jarbas dar bom dia quando eu bato três palmas?** Crie uma rotina com gatilho "três palmas" e ação "resumo do dia" ou "falar".

**Três palmas não funcionam.** Elas só valem se houver uma rotina habilitada com esse gatilho; sem ela, três palmas não fazem nada.

**Como paro o Modo Jarvis no meio?** Botão **Parar** em Rotinas (ou no passo do tutorial), ou diga "parar".

**A rotina das 8h não rodou.** O app precisava estar aberto; ela só dispara até 10 minutos depois do horário.
