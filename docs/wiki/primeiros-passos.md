---
id: primeiros-passos
titulo: Primeiros passos
resumo: O tutorial da primeira vez, em sete passos (Boas-vindas a Pronto): ferramentas, sessões, estilo de uso, voz, Modo Jarvis e pedidos para experimentar. Pode pular e refazer.
apelidos:
  - tutorial
  - tutorial inicial
  - primeira vez
  - primeiro uso
  - configurar o jarbas
  - assistente inicial
  - primeiros passos
  - começar do zero
  - conectar o claude code
  - fazer login no codex
  - refazer o tutorial
  - experimente agora
onde: Menu → Sistema → Ajuda e tutorial (Primeiros passos)
quem: [interface, voz]
cobre:
  - dialogo:first_run
  - dialogo:help
---

## O que é

Uma conversa curta que abre sozinha na primeira vez que você usa o Jarbas e leva poucos minutos. Tem sete passos: **Boas-vindas** (o que o Jarbas é, o que ele nunca faz e como ele deve te chamar; o nome fica guardado na Alma), **Contas**, **Sessões**, **Estilo de uso**, **Voz**, **Modo Jarvis** e **Pronto**. Você pode pular a qualquer momento (botão Pular ou Esc) e refazer depois; pular não faz o tutorial voltar a abrir sozinho.

**O layout.** Em janela larga o tutorial tem duas colunas: à esquerda a lista dos sete passos, numerados, com uma barra de progresso; à direita o passo atual, com o seu título e o número ("Passo 3 de 7"). Os passos já feitos mostram um ✓ e são botões: clicar num deles volta àquele passo (é o mesmo que **Voltar**, só que de uma vez). Em janela estreita a lista vira uma faixa acima do passo. A troca de passo é uma animação curta; com "reduzir movimento" ligado no Windows ela não acontece. Os botões de baixo são sempre os mesmos: **Pular**, **Voltar** e **Avançar** (**Seguir** no Estilo de uso, **Concluir** no último).

## Como usar por voz

Não há comando de voz para o tutorial: é só pela tela. Depois dele, pela voz, o Jarbas atende suas sessões pelo nome (páginas sessoes e sessoes-externas). O assistente de voz não abre sozinho: o passo Voz faz o essencial (microfone, palavra, voz da resposta) e ele continua em Menu → Voz e autonomia → Voz → Configurar….

## Como usar pela interface

Menu → Sistema → Ajuda e tutorial (Primeiros passos) (abre na Boas-vindas, mesmo depois de concluir ou pular).

- **Boas-vindas**: três cartões curtos com o que o Jarbas é, quando ele pergunta e o que fica neste computador ou vai para o cérebro (o texto de privacidade aparece inteiro). No alto, o reator do Jarbas, o campo "Como posso te chamar?" e uma saudação que muda enquanto você digita ("Prazer, Ana."). Digitar não grava nada: o nome só é guardado na Alma quando você clica em Avançar.
- **Contas**: mostra se o Claude Code, o Codex e o opencode estão instalados e conectados. Para o que não estiver conectado, "Abrir o terminal para conectar" abre uma janela do terminal do Windows, fora do Jarbas, já com o comando de login da própria ferramenta (`claude auth login`, `codex login`, `opencode auth login`). O login é todo na ferramenta; o Jarbas só confere de novo, sozinho a cada poucos segundos, e há o botão "Conferir de novo". O opencode aparece como "instalado" porque o login dele é conferido pela própria ferramenta. Abrir o terminal só funciona no Windows.
- **Sessões**: "Quer que eu passe a conhecer todas as suas sessões?" As respostas são "Sim, conhecer todas (recomendado)", "Escolher pastas…" (você marca as pastas que o Jarbas deve conhecer) e "Agora não". O Jarbas guarda só o título, a pasta, as datas e o tamanho de cada sessão, nunca o conteúdo das conversas, e confere de novo a cada 5 minutos. Com o índice já ligado, "Mudar escolha" deixa trocar para outras pastas ou usar "Desligar o índice", que apaga o que ele tinha guardado. Em Menu → Trabalho → Sessões externas o aviso "O Jarbas ainda não conhece todas as suas sessões" também oferece "Conhecer todas (recomendado)".
- **Estilo de uso**: uma pergunta só, "Quanto posso fazer sozinho nos seus projetos?", com duas respostas: **Perguntar sempre** (cada comando enviado às sessões vira um cartão) e **Automático (recomendado)**, já marcado (o Jarbas segue sozinho com o que não tem risco; destrutivos, caminhos fora do projeto e segredos sempre pedem o seu clique). Escolher não grava nada; o botão **Seguir**, que é um clique seu, aplica a resposta: põe o nível de autonomia padrão em Automático (se estava abaixo) ou em Perguntar (se estava acima) e ajusta o estilo dos cartões de permissão do Claude Code (página permissoes) para acompanhar. O padrão nunca vira "Autônomo total" por aqui, e um nível que já é Automático ou mais alto não é mexido ao escolher Automático. Quem já concluiu o tutorial não precisa passar de novo: o passo aparece ao reabrir os Primeiros passos, e a autonomia também muda em Menu → Voz e autonomia → Autonomia.
- **Voz** (opcional, nunca bloqueia: "Avançar" sempre funciona): se os motores de voz ainda não estão instalados, um único botão, "Baixar o pacote recomendado" (com o tamanho), baixa o pacote Padrão e liga a voz; nada é baixado nem ligado sem o seu clique, e o andamento do download aparece ali. Com os motores instalados e a voz ligada você escolhe o microfone e usa "Testar microfone" (o nível aparece numa barra), escolhe o **Estilo da voz** (Jarvis, Mordomo britânico, Grave leve ou Original), (velocidade, tom e efeito robótico ficam em "Ajustar voz") e clica em "Ouvir" para conferir (página voz), e a linha "Diga “Jarbas”" muda para "✓ palavra ouvida" quando o Jarbas escuta você dizer o nome. Os estilos Jarvis e Mordomo britânico precisam da voz natural (Kokoro); se ela faltar, há um botão para baixá-la, com o tamanho. O modelo de fábrica da palavra pode não pegar algumas vozes: se passar uns 20 segundos sem ouvir, o passo lembra que você pode chamar o Jarbas com duas palmas ou digitando. **Gravar a própria voz é opcional**: "Melhorar o reconhecimento da minha voz (opcional)" abre o assistente de voz direto no passo de gravação. Enquanto o passo está aberto, o Jarbas não abre conversa por voz (como no assistente); ao sair do passo, tudo volta ao normal.
- **Modo Jarvis** (opcional): mostra, numa linha do tempo de cinco momentos e em ordem, o que a rotina pronta faz: "Back in Black" no Spotify por 15 segundos, o cumprimento com o seu nome, os três sites abertos no navegador, as manchetes mais o Bitcoin e o medo e ganância, e as tarefas do dia. Sempre aparece o aviso de que os três sites (End Times, Jornal Bitcoin e GasNow) são do criador do Jarbas e de que dá para trocar tudo em Menu → Capacidades → Rotinas. A caixa **Ligar o Modo Jarvis** já vem marcada quando a rotina ainda não existe (senão mostra o estado real dela), e o passo diz como ela começa (três palmas, ou a frase "modo jarvis" se as palmas já são de outra rotina) e avisa que as palmas só funcionam com a voz ligada. **Testar agora** aplica a escolha e roda a rotina na hora (vira **Parar** enquanto roda; o que o Jarbas disse aparece ali). **Avançar** marcado liga o Modo Jarvis; desmarcado, desliga um que já exista e não cria nada. Pular ou Esc não mexe em nada.
- **Pronto**: "Concluir". Com a voz pronta, o último passo sugere "Diga “Jarbas, o que tem rodando?”"; sem ela, avisa que dá para configurá-la depois em Voz. Há também **Experimente agora**, com quatro pedidos de exemplo ("O que tem rodando?", "Lista as minhas tarefas", "Qual é o espaço livre no disco C?" e "Quais skills eu tenho?"). Clicar num deles põe o texto na caixa de mensagem do Jarbas, **sem enviar**, conclui o tutorial e fecha a janela: você revisa e aperta Enter. No modo sistema não existe caixa de texto; ali o clique só copia o pedido, e o tutorial continua aberto. O botão **Ver tudo o que dá para pedir** conclui o tutorial e abre a tela **O que pedir** (Menu → Sistema → O que pedir; página comecar).

## Limites e segurança

O Jarbas não guarda senha, token nem chave de nenhuma ferramenta: ele só lê se cada uma está instalada e conectada, nunca os arquivos de credencial delas, e o que a ferramenta responde sobre a conta (como e-mail ou plano) é descartado na hora. O terminal de login só abre com um clique seu, e o comando é sempre o da tabela fixa acima. Se você não aceitar "conhecer todas", o Jarbas continua listando as sessões como antes, só quando você abre o diálogo, sem guardar nada; "Desligar o índice" apaga o que ele guardou. O índice e as contas ficam nesta máquina.

## Perguntas frequentes

**Pulei o tutorial, como faço de novo?** Menu → Sistema → Ajuda e tutorial (Primeiros passos).

**O que o Jarbas lê no meu computador?** As pastas de sessões do Claude Code, do Codex e do opencode, só para listar títulos, pastas e datas, quando você deixa. Nunca arquivos de login nem o texto das conversas.

**O terminal de login não abriu.** Só abre no Windows e só com a ferramenta instalada; a janela mostra o comando exato. Depois de conectar, clique em "Conferir de novo".

**Não quero que ele conheça as minhas sessões.** Escolha "Agora não" no passo Sessões; se já ligou, reabra os Primeiros passos, vá em Sessões, "Mudar escolha" e "Desligar o índice". As sessões continuam podendo ser listadas na tela, no diálogo Sessões externas, quando você abrir.

**Escolhi "Automático" e o nível de autonomia não mudou.** Se o nível já era Automático ou mais alto, nada é mexido (nunca se rebaixa nem se sobe a Autônomo total por aqui). Autonomia se muda em Menu → Voz e autonomia → Autonomia.

**Como configuro a voz?** Pelo passo Voz dos Primeiros passos ou em Menu → Voz e autonomia → Voz → Configurar… (página voz).
