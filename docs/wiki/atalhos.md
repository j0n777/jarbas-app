---
id: atalhos
titulo: Atalhos do teclado e do mouse
resumo: Ctrl+N nova sessão, Ctrl+J painel de conversa, Ctrl+Tab entre janelas, Ctrl+Shift+W fecha a janela, copiar e selecionar tudo, Esc, Ctrl+Shift+J no modo sistema e os gestos do canvas.
apelidos:
  - atalhos
  - teclas de atalho
  - ctrl+n
  - ctrl+j
  - ctrl+b
  - ctrl+shift+j
  - ctrl+shift+m
  - ctrl+shift+i
  - ctrl+tab
  - ctrl+shift+w
  - copiar texto
  - selecionar tudo
  - colar no terminal
  - abrir o menu
  - teclado
  - como dar zoom no canvas
  - zoom in
  - zoom out
  - aproximar e afastar
  - mover o canvas
onde: Teclado, em qualquer janela do Jarbas
quem: [interface]
cobre:
  - tela:Atalhos
---

## O que é

Atalhos que o app reconhece. Nas janelas de terminal do modo canvas, Ctrl+J, Ctrl+N, Ctrl+Tab, Ctrl+Shift+Tab, Ctrl+Shift+W e os de zoom (Ctrl +, Ctrl − e Ctrl 0) não vão para o terminal: o app fica com eles. (No macOS, Cmd no lugar de Ctrl.)

## Como usar por voz

Não há atalho de voz. Pela voz valem a palavra "Jarbas" ou duas palmas para acordar, e os comandos "parar" (ou "para", "pare", "stop", "chega", "silêncio"), "cancela" (ou "cancelar", "esquece", "para tudo", "pode parar") e "repete"; e, para o modo ilha, "minimiza", "modo ilha" ou "recolhe", e "abre o Jarbas" ou "abre a tela".

## Como usar pela interface

- **Ctrl+N**: abre o diálogo "Nova sessão" (só com o Jarbas conectado e sem outro diálogo aberto).
- **Ctrl+B**: mostra e recolhe a lista de sessões à esquerda (modo canvas; num terminal ou campo de texto a tecla continua dele). Na lista: setas navegam, **Enter** abre, **F2** renomeia, **Espaço** marca, **Shift+F10** abre as ações.
- **Ctrl+J**: abre e fecha o painel de conversa do dock (modo canvas). **Esc** ou o **✕** do painel fecham.
- **Ctrl+Tab** e **Ctrl+Shift+Tab**: passam para a próxima ou a anterior janela do canvas (uma janela minimizada volta e fica na frente).
- **Ctrl+Shift+W**: faz o que o botão vermelho da janela em foco faz: fecha uma sessão que já terminou e, se ela estiver rodando, pergunta antes de parar. O Ctrl+W comum continua do terminal (apagar a palavra antes do cursor). Não vale com um diálogo aberto.
- **Selecionar e copiar**: o texto das mensagens, dos cartões e dos diálogos pode ser selecionado com o mouse e copiado com **Ctrl+C**. **Ctrl+A** num campo de texto seleciona o texto do campo; fora de um campo, seleciona só o conteúdo do painel onde você está (o diálogo, a conversa ou o painel da ilha), nunca a tela inteira. O clique direito mostra **Recortar**, **Copiar**, **Colar** e **Selecionar tudo** nos campos e **Copiar** num texto selecionado.
- **Terminal**: arraste para selecionar; **Ctrl+C** com algo selecionado copia (sem seleção é o Ctrl+C de sempre, que interrompe o programa); **Ctrl+Shift+C** copia; **Ctrl+V** ou **Ctrl+Shift+V** colam; **Ctrl+Shift+A** seleciona tudo (o Ctrl+A comum é do shell: início da linha). Clique direito: copia a seleção ou, sem seleção, cola. Se o programa do terminal usa o mouse, segure Shift ao arrastar para selecionar.
- **Janelas do canvas**: clique duas vezes na barra de título para maximizar e restaurar. A chave **Janelas: Mosaico | Livre** (canto inferior esquerdo) alterna entre janelas organizadas sozinhas e janelas livres; no modo Livre nenhuma janela arrastada passa por baixo da barra; no modo Livre, **Organizar janelas** arruma todas lado a lado de uma vez. O Jarbas lembra tudo ao reabrir: as janelas abertas e fechadas, posição, tamanho, ordem na frente, minimizadas e maximizadas, o modo, o zoom e a posição do canvas, e o tamanho, o lugar e o "maximizada" da própria janela do Jarbas (se o monitor mudou, ela volta para uma tela que existe).
- No painel: **Enter** envia a mensagem; **Shift+Enter** quebra a linha.
- **Ctrl+Shift+M**: abre o Menu (atalho global, nos dois modos): traz o Jarbas à frente e abre o Menu da ilha (modo canvas) ou do dock (modo sistema). Se outro programa já usa essa combinação, ela não funciona; o botão ☰ da ilha e o Menu do dock continuam.
- **Ctrl+Alt+J**: recolhe o Jarbas para a ilha e, de novo, traz tudo de volta (atalho global, nos dois modos).
- **Ctrl+Shift+J**: foca o dock (atalho global, registrado só no modo sistema).
- Canvas: arraste o fundo, ou segure **Espaço** e arraste em qualquer lugar, ou use o botão do meio para mover; **Ctrl+roda do mouse** dá zoom (de 0,4× a 2×); a roda sozinha sobre o fundo também move.
- **Zoom do canvas**: **Ctrl +** aproxima, **Ctrl −** afasta e **Ctrl 0** volta a 100%. No canto inferior direito há os botões **−**, a porcentagem (clique para 100%), **+** e **Ajustar**, que mostra todas as janelas na tela (o mesmo que clicar duas vezes no fundo).
- Menu (☰): Enter, Espaço ou seta para baixo abrem no primeiro item; seta para cima abre no último; setas, Home e End navegam; **Esc** fecha.
- Na ilha, **Esc** recolhe o painel expandido.
- Nos cartões de confirmação comuns, Confirmar vale com o clique ou com Enter, e "sim" (falado ou digitado) quando há um só pedido; nos destrutivos, só o clique do mouse.

## Limites e segurança

Não há atalho que confirme pedidos, aprove memórias, mude a autonomia ou apague dados: tudo isso exige clique do mouse na tela.

## Perguntas frequentes

**Qual o atalho para falar com o Jarbas?** Ctrl+J abre o painel de conversa; por voz, diga "Jarbas".

**O atalho global não funciona.** O Ctrl+Shift+J só existe no modo sistema e depende de o Windows deixar o app registrá-lo.

**O Ctrl+Shift+M não abre o Menu.** Outro programa pode estar com essa combinação; use o botão ☰ da ilha (sempre visível) ou o Menu do dock.

**Ctrl+N não abre nada.** Ele só vale com o Jarbas conectado e sem outro diálogo aberto.
