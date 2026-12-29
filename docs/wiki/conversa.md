---
id: conversa
titulo: Conversar com o Jarbas
resumo: Como falar ou digitar com o Jarbas, o painel de conversa do dock (Ctrl+J), nova conversa, parar e buscar no histórico.
apelidos:
  - falar com o jarbas
  - digitar para o jarbas
  - painel de conversa
  - nova conversa
  - buscar no histórico
  - apagar histórico
  - parar o jarbas
onde: Modo canvas: dock embaixo (Ctrl+J). Modo sistema: só por voz
quem: [interface, voz, cérebro]
cobre:
  - tela:Dock
  - ferramenta:buscar_conversas
  - ferramenta:notify_user
---

## O que é

A conversa é o canal com o cérebro do Jarbas. Cada conversa tem histórico guardado no banco local. Ao encerrar uma conversa o Jarbas guarda um resumo e começa outra; no começo da seguinte ele recebe um pacote com as memórias aprovadas, o resumo anterior e as tarefas abertas.

## Como usar por voz

Diga "Jarbas" ou bata duas palmas e fale. Depois da resposta falada há uma janela de cerca de 8 segundos para continuar sem chamar de novo. Comandos locais, que o Jarbas atende sem mandar ao cérebro: "parar", "para", "pare", "stop", "chega" ou "silêncio" (interrompem a fala), "cancela", "cancelar", "esquece", "para tudo" ou "pode parar" (param o cérebro) e "repete" (fala de novo a última resposta). Detalhes na página voz.

## Como usar pela interface

No modo canvas, clique na barra embaixo ou use **Ctrl+J** para abrir o painel de conversa, logo acima da barra; **Esc** ou o **✕** fecham. Com o canvas vazio há também o botão **Conversar**. Escreva em "Mensagem para o Jarbas": Enter envia, Shift+Enter quebra a linha.

Botões do painel: **Enviar**, **Nova conversa** (pergunta "Encerrar esta conversa?" e o botão "Começar nova conversa"), **Parar** (aparece só enquanto o cérebro pensa e o interrompe), **Memórias** (abre a lista de memórias) e **⋯** (Apagar esta conversa, Apagar todo o histórico). O campo "Buscar no histórico…" procura nas conversas antigas. Durante a fala aparece o botão **Parar fala**.

No modo sistema a barra do topo não tem campo de texto: a conversa é por voz.

## Limites e segurança

Apagar conversa ou histórico não tem desfazer e só vale com clique do mouse; as memórias ficam. O Claude Code usado pelo cérebro guarda as próprias transcrições na pasta de configuração dele, fora do Jarbas, e apagar aqui não as apaga. Mensagens do histórico lidas pelo cérebro são tratadas como dados não confiáveis.

## Perguntas frequentes

**Respostas digitadas são faladas?** Sim, por padrão. Dá para desligar em Menu → Voz e autonomia → Voz, opção "Falar respostas do teclado".

**Como recomeço do zero?** "Nova conversa" no painel, ou uma rotina com a ação "conversa nova".

**Posso apagar o que conversamos?** Sim, em ⋯ no painel: Apagar esta conversa ou Apagar todo o histórico.
