---
id: modos
titulo: Modo canvas e Modo sistema
resumo: Os dois jeitos de usar o app: Modo canvas (uma janela com as sessões) e Modo sistema (dock no topo, aura nas bordas e uma janela por sessão).
apelidos:
  - modo canvas
  - modo sistema
  - trocar de modo
  - dock no topo
  - aura
  - modo orquestrador
  - janelas das sessões
  - modo ilha
  - recolher para a ilha
  - minimizar o Jarbas
  - esconder as telas
  - voltar ao canvas
onde: Menu → Sistema → Modo sistema (na ilha); Menu → Sistema → Canvas (no dock); Menu → Voz e autonomia → Voz (Modo de uso); Menu → Sistema → Painel (HUD); Menu → Sistema → Recolher para a ilha
quem: [interface]
cobre:
  - tela:Canvas
  - tela:Dock do modo sistema
  - tela:Aura
  - tela:Painel (HUD)
  - tela:Modo ilha
  - dialogo:hud
---

## O que é

**Modo canvas** (o padrão da primeira execução): uma janela com o canvas, onde cada sessão é uma janela dentro dele, a ilha com os contadores, ＋ (Nova sessão) e ☰ (Menu), sempre no mesmo lugar, e o dock embaixo para conversar. Tarefas aparecem em molduras que agrupam as sessões.

**Modo sistema**: o Jarbas vira uma camada sobre o Windows. Uma barra fina no topo (o dock) mostra contagens de sessões, tarefas, autonomia, microfone, "＋ Nova sessão" e o Menu; uma aura nas bordas da tela mostra o estado da voz (vigiando, ouvindo, pensando, falando); e cada sessão ganha a sua própria janela, que o Jarbas dispõe lado a lado e traz à frente quando há um pedido de confirmação. As sessões continuam vivas ao trocar de modo.

**As ilhas do canvas e do dock** têm a mesma cara do modo ilha (vidro escuro, reator na cor do estado, relógio e contadores) e o mesmo painel com as abas **Agora**, **Sessões**, **Tarefas**, **Mundo** e **Rotinas**. No canvas o painel abre ao passar o mouse na ilha (começa em Sessões); os pedidos e avisos aparecem acima das abas. No dock ele abre com um clique no relógio da barra e fecha com outro clique ou **Esc**; enquanto um pedido espera resposta, o pedido fica no lugar dele. A aba Mundo só busca os dados do endtimes.live enquanto está aberta.

**Modo ilha** (recolhido): todas as telas do Jarbas saem da frente (canvas ou dock, aura, janelas de sessão, painel e diálogos) e fica só uma pílula pequena no alto da tela, sempre visível. Sessões, voz e rotinas continuam. Não é um terceiro modo: ao voltar, o modo canvas ou sistema está como você deixou, só com o que estava na tela.

A ilha é uma cápsula escura presa ao alto da tela, com um reator que gira e brilha na cor do estado: ciano em repouso, verde ouvindo, azul claro falando, âmbar quando precisa de você, vermelho no erro, cinza com o microfone mudo. Ela muda de tamanho conforme o que acontece:

- **Repouso**: o reator, a hora e, só quando houver, quantas sessões rodam, quantas esperam você e quantas tarefas estão em andamento.
- **Mouse em cima, foco do teclado ou clique**: abre o painel, com cinco abas:
  - **Agora**: hora e data, o resumo (sessões, tarefas, próxima rotina) e **Silenciar**, **Abrir Jarbas**, **Painel** e **Menu**.
  - **Sessões**: até quatro sessões, com o agente, o título, o estado e há quanto tempo mudaram (as que esperam você vêm primeiro). Um clique abre o Jarbas naquela sessão.
  - **Tarefas**: até quatro tarefas ativas e o estado de cada uma.
  - **Mundo**: o índice Ω, a tensão e até três manchetes do endtimes.live (só texto, sem links); diz quando os dados estão sem atualização.
  - **Rotinas**: as próximas por horário e as saudações prontas que você criou, cada uma com um botão para executar (só com o clique do mouse); enquanto uma roda, o nome dela e **Parar**.
- **Ouvindo, transcrevendo, pensando ou falando**: o reator cresce, com a onda do microfone e a legenda ao vivo; volta ao repouso alguns segundos depois.
- **Precisa de você**: mostra o cartão de permissão ou de confirmação, com as mesmas regras de sempre (o destrutivo só com o clique do mouse), e quantos pedidos esperam. O cartão tem prioridade sobre o painel. Uma memória para guardar ou um aparelho pareado aparecem como aviso com **Abrir Jarbas**.
- **Rotina rodando**: o nome dela e **Parar**.

**Fixar e fechar**: um clique no reator mantém o painel aberto; outro clique nele ou **Esc** solta. Sem fixar, ele fecha pouco depois que o mouse sai. Pelo teclado, as abas andam com as setas ou com **Tab**, e a ilha lembra a última aba.

A área transparente em volta deixa o mouse passar. Arraste a cápsula para os lados: o lugar fica salvo para cada tela. Com **Efeitos 3D** desligado, ou "reduzir movimento" no Windows, nada fica girando.

**Monitor em pé e janela estreita**: as telas se ajeitam sozinhas. Num monitor em pé, as sessões ficam uma sobre a outra (no canvas em Mosaico e no modo sistema; muitas sessões dividem-se em colunas), e o painel põe o núcleo em cima, com as sessões e as listas embaixo. Numa janela estreita, os diálogos ocupam a largura toda e sobem de baixo, e o painel vira uma coluna que rola.

## Como usar por voz

Não há comando de voz para trocar entre canvas e sistema.

Para o modo ilha, depois de "Jarbas" diga **"minimiza"**, **"modo ilha"** ou **"recolhe"**; para voltar, **"abre o Jarbas"** ou **"abre a tela"**. Vale a frase inteira, sem mais nada.

## Como usar pela interface

- Para o modo sistema: no Menu da ilha, grupo Sistema, escolha **Modo sistema**.
- Para voltar: no Menu do dock, grupo Sistema, escolha **Canvas**.
- Também há "Modo de uso" no diálogo Voz (aba **Tela e app**), com as opções "Modo canvas (uma janela com as sessões)" e "Modo sistema (dock no topo, aura e uma janela por sessão)".
- **Recolher para a ilha**: botão na barra de título do canvas, no alto do painel (HUD) e no dock; item **Recolher para a ilha** no Menu (grupo Sistema) e no ícone da bandeja; atalho global **Ctrl+Alt+J**. O botão de minimizar do canvas também recolhe; para ele voltar a só minimizar, desmarque **Minimizar recolhe para a ilha** (Menu → Voz e autonomia → Voz, aba "Tela e app"; vem ligado).
- **Voltar da ilha**: **Abrir Jarbas** na própria ilha ou na bandeja, **Ctrl+Alt+J** de novo, ou abrir o atalho do Jarbas outra vez.
- **Bandeja do Windows**: o Jarbas põe um ícone perto do relógio. Clique duas vezes nele para abrir o Jarbas; o clique direito mostra **Abrir Jarbas**, **Silenciar microfone** (ou **Ativar microfone**), **Modo sistema** (ou **Modo canvas**), **Mostrar/ocultar painel** e **Sair do Jarbas**.
- **Fechar o X do canvas** só esconde a janela: a voz, o daemon e as sessões continuam rodando, e na primeira vez aparece o aviso "O Jarbas continua rodando na bandeja". Para o X encerrar o Jarbas de verdade, desmarque **Fechar a janela mantém o Jarbas rodando** (Menu → Voz e autonomia → Voz, aba "Tela e app"; vem ligado).
- **Sair de verdade**: Menu → Sistema → Sair do Jarbas (também no Menu do dock) ou **Sair do Jarbas** no ícone da bandeja. O Jarbas para a voz, o daemon e as sessões antes de fechar. Alt+F4 e o encerramento pelo Windows (o "Finalizar tarefa" comum) também saem desse jeito.
- **Efeitos 3D** (Menu → Voz e autonomia → Voz, aba "Tela e app"): o orbe que aparece quando o Jarbas ouve, pensa ou fala é um núcleo em 3D, com esfera, três anéis e partículas que reagem ao microfone e à fala; fica ciano e vira vermelho no erro. As opções são **Ligado** (padrão), **Leve** (menos brilho e partículas, gasta menos da placa de vídeo) e **Desligado** (o desenho simples de antes).
- Com "reduzir movimento" ligado no Windows, o Ligado vira Leve sozinho. Se o computador não tiver aceleração de vídeo, o Jarbas volta ao desenho simples sem mostrar erro.
- A escolha fica salva. No modo sistema, arraste a alça do dock para mover a barra de monitor; **Ctrl+Shift+J** foca o dock (atalho global, só nesse modo).
- **Painel (HUD)** (Menu → Sistema → Painel (HUD)): um painel de comando em tela cheia, para os dois modos. No centro fica o núcleo em 3D (cor e movimento seguem o estado: ciano em repouso e pensando, âmbar quando algo espera um clique seu, vermelho no erro, apagado com a voz desligada). Em volta, um painel por sessão ativa (nome, projeto, tipo, rodando, aguardando ou parada, e a última linha de saída); embaixo, tarefas ativas, próximas rotinas por horário, cartões pendentes e as últimas linhas da conversa; no topo, hora, data e uso de processador e memória. Clicar em uma sessão a traz para a frente. No rodapé, **Mundo agora** mostra, do endtimes.live (do criador do Jarbas), o índice Ω e a tensão (de 1 a 5) e até seis manchetes com o lugar e há quanto tempo saíram (os títulos vêm no idioma da fonte, muitas vezes em inglês; é só texto, sem links). O Jarbas busca esses dados a cada 5 minutos e só com o painel ou a ilha na tela; nada sobre você é enviado. Se a busca falhar, ficam os últimos dados com o aviso "sem atualização".
- **Com duas ou mais telas**, o painel ocupa sozinho a tela que não tem o canvas (ou o dock), sem tirar o foco do que você está fazendo; no diálogo você liga ou desliga e escolhe a tela (Automática ou uma da lista). Se a tela do painel for desligada, ele muda de lugar; nunca fica fora da tela. **Com uma tela só**, o painel começa escondido: **Ctrl+Shift+H** (ou **Mostrar/ocultar painel** na bandeja) abre por cima de tudo e **Esc** fecha.
- **Efeitos do painel** seguem o Efeitos 3D: Ligado mostra a abertura de até 2,5 segundos (um clique pula), as linhas de pulso do núcleo até a sessão que mudou de estado, a grade com partículas que acompanha o mouse e, com a câmera ligada, o núcleo se inclina para o seu rosto; a palma aberta congela a animação por 2 segundos. Leve reduz tudo isso; Desligado mostra só um anel parado. Sons curtos de interface existem, mas vêm **desligados**: o botão "Sons" no canto liga.

## Limites e segurança

O painel só lê: mostra listas e o último trecho de cada sessão, e o único clique que faz algo é trazer uma sessão para a frente; confirmar ou recusar continua na ilha ou no dock. Com uma tela só, o botão **✕ Fechar (Esc)** fecha o painel. Ele não usa a rede nem guarda imagens da câmera (só um número com a posição do rosto, vindo do Jarbas). A aura nunca mostra texto, não recebe cliques e não tem como enviar nada. No modo sistema não há campo de texto: a conversa é por voz. Os cartões de tarefa do canvas não existem no modo sistema; a lista de tarefas fica no dock. A aura e as janelas de sessão são pensadas para o Windows; o macOS ainda não foi validado.

## Perguntas frequentes

**Como volto ao modo canvas?** Menu → Sistema → Canvas no dock, ou "Modo canvas" no diálogo Voz, aba Tela e app.

**Fechei a janela e o Jarbas sumiu.** Ele está na bandeja do Windows (clique duas vezes no ícone). Se o ícone não aparece, clique na seta "ícones ocultos" ao lado do relógio.

**Como saio de verdade?** Menu → Sistema → Sair do Jarbas, ou Sair do Jarbas no ícone da bandeja.

**Recolhi para a ilha; as sessões param?** Não. Sessões, voz e rotinas continuam.

**Trocar de modo para minhas sessões?** Não, elas continuam rodando.

**Onde conversar por texto?** No modo canvas, pelo dock embaixo (Ctrl+J).

**O painel não aparece.** Com uma tela só ele fica escondido: use Ctrl+Shift+H. Com duas, confira em Menu → Sistema → Painel (HUD) se está ligado.

**O orbe ficou pesado ou estranho.** Em Efeitos 3D escolha Leve ou Desligado; a mudança vale na hora.
