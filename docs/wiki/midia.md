---
id: midia
titulo: Música e volume
resumo: Pause, pule faixas, mude o volume ou peça uma busca no Spotify por voz, usando as teclas de mídia do Windows, sem conta e sem API paga.
apelidos:
  - música
  - pausar a música
  - tocar a música
  - próxima música
  - música anterior
  - aumentar o volume
  - diminuir o volume
  - mudo
  - tirar o som
  - spotify
  - abrir o spotify
  - procurar no spotify
  - teclas de mídia
  - tocar uma música específica
  - música ao bater palmas
  - modo jarvis
  - controle de mídia
onde: Sem item no Menu: peça por voz ou no chat ("Jarbas, pausa a música", "Jarbas, abre o Spotify e procura Legião Urbana")
quem: [voz, cérebro]
cobre:
  - ferramenta:midia
---

## O que é

O Jarbas aperta as teclas de mídia do teclado do Windows por você: tocar ou pausar, próxima, anterior, volume mais, volume menos e mudo. Elas atuam no player que estiver ativo (Spotify, navegador, YouTube, o que for), exatamente como as teclas de mídia do teclado. Também abre o aplicativo do Spotify já numa busca. Tudo local: não precisa de conta, de chave nem de API, e nada sai do computador.

## Como usar por voz

- "Jarbas, pausa a música" ou "toca a música": tocar ou pausar, a mesma tecla alterna.
- "Jarbas, próxima" e "Jarbas, volta a música": próxima faixa e faixa anterior.
- "Jarbas, aumenta o volume" e "Jarbas, abaixa o volume": cada pedido dá cerca de 10% (cinco toques da tecla, de 2% cada); dá para pedir mais ou menos toques ("aumenta o volume bastante").
- "Jarbas, tira o som" liga ou desliga o mudo do sistema.
- "Jarbas, abre o Spotify e procura Legião Urbana": abre o app do Spotify na busca por esse texto (até 120 caracteres). O Jarbas não aperta o play: você escolhe o resultado no app.

Uma **rotina** (página rotinas) também pode tocar uma faixa do Spotify: a ação "tocar música no Spotify" toca a faixa do link que você colou por 5 a 25 segundos e pausa (abre o Spotify se ele estiver fechado). O Jarbas usa o programa de comandos que vem com o próprio app do Spotify e confere se a faixa tocando é mesmo a pedida; numa versão antiga do Spotify, sem esse programa, a rotina segue sem a música. É o que o Modo Jarvis faz com "Back in Black". Só funciona no Windows e com o app do Spotify; sem ele a rotina segue sem a música.

Para escolher a faixa de uma rotina há três jeitos (página rotinas): a lista de clássicos que vem no app, a busca pelo nome (no Spotify instalado e aberto; a busca não toca nada) ou o link colado.

Não pede cartão de confirmação, em nenhum nível de autonomia: é local e se desfaz com a tecla contrária.

## Como usar pela interface

Não há tela própria; o recurso é só por voz ou pelo chat (a música de uma rotina é escolhida na tela Rotinas). As teclas de mídia reais do seu teclado continuam funcionando como sempre.

## Limites e segurança

- Só no Windows. No macOS e no Linux o Jarbas responde "não suportado neste sistema".
- O Jarbas não vê o player: ele envia a tecla, mas não sabe se a música pausou ou se o volume mudou. Se nenhum player estiver ativo, nada acontece.
- A busca do Spotify abre o app pelo endereço `spotify:search:` do próprio Spotify; sem o app instalado, o Windows pergunta com qual aplicativo abrir. O texto da busca é limpo (sem caracteres de controle) e nunca passa por um terminal.
- A auditoria guarda só o nome da ação (por exemplo, volume mais) e se deu certo; nunca o texto da busca.
- Durante o fechamento automático de uma conversa (quando o Jarbas propõe memórias), a ferramenta fica desligada.

## Perguntas frequentes

**Pausou, mas o Jarbas disse que só "mandou"?** É de propósito: ele aperta a tecla e não confere o resultado.

**Funciona com qualquer player?** Com os que respondem às teclas de mídia do Windows, que são a maioria (Spotify, navegadores, VLC, YouTube Music).

**Dá para pedir uma música específica?** Na conversa, só abrir a busca no Spotify; dar o play continua sendo com você. Numa rotina você escolhe a faixa e o Jarbas toca.

**Posso mudar o volume de um app só?** Não: as teclas mexem no volume geral do sistema.
