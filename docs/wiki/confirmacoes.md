---
id: confirmacoes
titulo: Confirmações e pedidos do Jarbas
resumo: Aprovar ou recusar o que o Jarbas pede: cartão "Jarbas pede confirmação #N", clique ou Enter, "sim" (um só pedido), "confirmo N" e a regra dos destrutivos, que só o clique libera.
apelidos:
  - confirmar um pedido
  - aprovar pedido
  - recusar pedido
  - jarbas pede confirmação
  - confirmo
  - recuso
  - confirmo destrutivo
  - sim
  - pode
  - manda ver
  - confirma
  - pedido expirou
  - pedido destrutivo
  - o jarbas está esperando
onde: Ilha ou dock: cartão "Jarbas pede confirmação"
quem: [interface, voz]
cobre:
  - tela:Cartão de confirmação
---

## O que é

Quando o Jarbas quer enviar texto a uma sessão, parar uma sessão ou abrir uma sessão e o nível de autonomia não deixa fazer sozinho, aparece um cartão no topo da ilha (ou do dock): "Jarbas pede confirmação #N", com a ação ("Enviar texto à sessão", "Parar a sessão", "Abrir uma sessão" ou "Retomar uma sessão", que mostra o nome e a pasta da sessão a retomar e o pedido, se houver), a sessão, o texto exato e uma contagem "expira em …". Um pedido não respondido expira em 4 minutos. Se o texto for destrutivo ou ilegível, o cartão traz "⚠ destrutivo" com duas linhas curtas escritas pelo próprio app (não pelo Jarbas): **O que faz** (por exemplo, "Apaga a pasta `dist` e tudo dentro, sem lixeira." ou "Envia DELETE para api.exemplo.com") e **O que pode acontecer**; mostra também a pasta da sessão e, separado em outra linha, o objetivo que o Jarbas declarou, marcado como **Segundo o Jarbas:** (é palavra dele, e nunca muda o aviso de risco).

Contam como destrutivos, em qualquer nível de autonomia: apagar ou sobrescrever arquivos, git que reescreve ou apaga (force push, reset --hard, clean…), comandos de banco que apagam e requisições de rede que escrevem: `curl`, `wget`, `Invoke-WebRequest`, `Invoke-RestMethod` e `http` com método DELETE, PUT ou PATCH (também `curl -T`). Ler (GET, HEAD) e POST não entram nessa regra.

## Como usar por voz

O Jarbas lê o pedido em voz alta começando por "Jarbas pede:" e o número. Se há **um só** pedido esperando e ele não é destrutivo, basta responder na escuta que abre logo depois do que o Jarbas falou: "sim", "pode", "confirma", "confirmo" ou "manda ver" para aprovar; "não", "recusa" ou "recuso" para recusar (a palavra solta, sem mais nada na frase; "cancela" para a escuta e deixa o pedido esperando até expirar). Fora dessa escuta, ou com dois ou mais pedidos abertos, vale o número. Para um pedido comum, responda "confirmo N" ou "recuso N", com N de 1 a 20, em número ou por extenso, podendo começar pela palavra de ativação na mesma fala ("Jarbas, confirmo três" ou "Ei Jarbas, confirmo três"). Só essa forma exata é aceita: outra saudação na frente ("olá Jarbas", "ok Jarbas") também é recusada; qualquer variação ("confirmo três destrutivo", palavras a mais, número fora da faixa) é recusada com um aviso falado e não vai ao cérebro. Para pedidos destrutivos ou ilegíveis do Jarbas a voz nunca confirma: o Jarbas avisa que precisa do clique no botão do cartão. (O cartão de permissão de uma sessão tem as próprias regras de voz: página permissoes.) Uma rotina também nunca confirma nem recusa pedidos.

## Como usar pela interface

- Clique em **Confirmar** ou **Recusar** no cartão. Num pedido comum, Confirmar vale na hora, com o clique ou com Enter; sem pausa e sem precisar rolar o texto. Num pedido **destrutivo** ou ilegível, Confirmar só vale com clique real do mouse (Enter e Espaço não confirmam), depois de uma pequena pausa depois que o botão aparece ou muda de lugar; se o texto for longo, o botão só habilita depois de rolar até o fim. Recusar sempre funciona, também pelo teclado.
- Se você estiver com um diálogo aberto quando o cartão chegar, o diálogo mostra "1 pedido esperando você" com o botão **Ver**, que traz o cartão para a frente sem fechar o que você estava fazendo.
- Digitado, na conversa do Jarbas: "sim" (ou "pode", "confirma", "confirmo", "manda ver") ou "não" (ou "recusa", "recuso", "cancela") quando há **um só** pedido esperando e ele é comum; com dois ou mais, "confirmo N" ou "recuso N". Sem nenhum pedido esperando, "sim" é só conversa e vai ao Jarbas. Pedido destrutivo ou ilegível **não** se confirma digitando (a antiga forma "confirmo N destrutivo" foi removida e responde com um aviso apontando o botão): só o clique em Confirmar. "recuso N" continua valendo, porque recusar é seguro.
- Propostas de memória têm o botão **Aprovar** em vez de Confirmar (página memorias).

## Limites e segurança

O Jarbas não consegue aprovar nada por conta própria e não pede que você digite "confirmo" nem "sim": o pedido, com o número, aparece para você na interface. Comandos destrutivos ou ilegíveis sempre pedem confirmação, em qualquer nível de autonomia. Texto vindo de sessões ou de dados não confiáveis nunca confirma nada. Há só uma confirmação pendente por vez; enquanto ela espera, o Jarbas não repete o pedido.

## Perguntas frequentes

**Posso confirmar por voz?** Só pedidos comuns: "sim" quando há um só pedido (na escuta logo depois da fala do Jarbas), ou "confirmo N" / "recuso N". Destrutivo, não: nem por voz nem digitando nem com Enter, só o clique no cartão (a exceção é a permissão de uma sessão com a chave de voz ligada, página permissoes); o Jarbas responde "pedido destrutivo: só pelo clique no cartão".

**Digitei "confirmo N destrutivo" e nada aconteceu.** Essa forma não existe mais; clique em Confirmar no cartão.

**O pedido expirou.** Peça de novo ao Jarbas; pedidos sem resposta expiram em 4 minutos.

**Por que o Confirmar não clica?** Num pedido destrutivo ele precisa de clique do mouse e de uns instantes parado, e se o texto for longo, de rolar até o fim antes. Num pedido comum vale na hora; se não vale, veja se o cartão já expirou.

**O que é "permissão" da sessão?** É outro cartão: quando o Claude de uma sessão pede permissão, aparece "Claude pede permissão #N" na ilha, com Permitir uma vez, Sempre neste projeto e Recusar. O Jarbas também avisa em voz alta e você pode responder falando (página permissoes). Se o Jarbas não estiver aberto para mostrar o cartão, ou ele expirar em 90 segundos, você responde no terminal da sessão, como antes.
