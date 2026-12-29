---
id: cerebro
titulo: Cérebro
resumo: Com qual cérebro o Jarbas pensa: o Claude da sua assinatura ou uma API (OpenRouter, OpenAI, Gemini, opencode ou a sua). Só você troca, pela interface.
apelidos:
  - trocar o cérebro
  - cérebro do jarbas
  - trocar o modelo
  - qual modelo
  - usar o opus
  - usar o haiku
  - usar o sonnet
  - modelo do jarbas
  - jarbas mais rápido
  - jarbas mais inteligente
  - usar openrouter
  - usar a minha chave
  - usar gpt
  - usar gemini
  - usar opencode
  - roteador
  - jev
  - roteador jev
onde: Menu → Capacidades → Cérebro
quem: [interface]
cobre:
  - dialogo:brain
---

## O que é

O cérebro é quem pensa por trás do Jarbas. Por padrão é o Claude Code rodando na sua assinatura, e você escolhe o modelo: **Sonnet** (padrão, equilibrado e rápido o bastante para a voz), **Haiku** (o mais rápido, para pedidos simples), **Opus** (o mais forte e o mais lento) ou **Padrão da assinatura**.

Você também pode usar uma API compatível com a da OpenAI: **OpenRouter**, **OpenAI**, **Gemini (API)**, **opencode Zen**, **opencode Go** ou **Personalizado** (qualquer endereço que fale esse formato, até um servidor no seu próprio computador, como o Ollama). Nesse caso você informa o modelo, cola a sua chave e usa o botão Testar.

## Como usar por voz

Não dá para trocar por voz. Se você pedir, o Jarbas diz onde fica a opção.

## Como usar pela interface

Abra Menu → Capacidades → Cérebro. No alto, a linha **Ativo agora** diz qual cérebro está respondendo (por exemplo "OpenRouter · anthropic/claude-sonnet-4"). Escolher um provedor na lista é só um **rascunho**: o cérebro ativo não muda até você tocar em **Usar este cérebro**.

Com o Claude, escolha o modelo na lista e toque em Usar este cérebro.

Com uma API, siga a tela de cima para baixo: o endereço (só no Personalizado), a chave (cole e toque em Salvar chave), Testar (o resultado aparece ao lado) e o modelo; depois, Usar este cérebro. Num endereço do próprio computador aparece também o **Modo**: Leve (rápido, só conversa e leitura, o padrão ali) ou Completo. O botão Usar este cérebro só liga quando há modelo e chave salva (um servidor Personalizado no próprio computador dispensa a chave; precisa do endereço) e diz o que falta. Se você toca em Testar com o campo do modelo vazio, o Jarbas escolhe um modelo que o provedor realmente lista (no OpenRouter, um Claude Sonnet ou um GPT, se houver na lista) e o grava só para aquele provedor; você pode trocar. O Jarbas nunca inventa um modelo. No Personalizado, digite também o endereço: https, ou http só para o próprio computador. O Testar confere a chave e o endereço sem gastar crédito e avisa se o modelo não está na lista ou pode não aceitar ferramentas. Cada provedor guarda o seu modelo e a sua chave, então dá para alternar sem digitar de novo.

Se o Jarbas está parado, a troca vale na hora; se está no meio de uma resposta, ela termina no cérebro antigo e a próxima já usa o novo.

**Modelo local** e **Roteador (Jev)** ficam mais abaixo, em duas seções fechadas; cada uma se abre sozinha quando há algo rodando, baixando ou com falha nela (o roteador, quando está ligado). Se as configurações não carregarem, o botão **Tentar de novo** lê outra vez.

**Roteador (Jev).** Na sua seção fica o Roteador (Jev), **desligado por padrão**: um modelo pequeno do OpenRouter olha cada pedido antes do cérebro e escolhe o caminho. Pode rodar uma das suas rotinas de frase (quando você diz de outro jeito o que a rotina espera), responder na hora uma pergunta curta com um modelo barato, ou mandar ao cérebro como sempre. Só liga com a chave do OpenRouter salva (ele usa essa chave mesmo com o cérebro em Claude). Os campos são a confiança para agir, em três predefinições (Cauteloso 0,9, **Equilibrado 0,8, o padrão**, Solto 0,7; um valor antigo fora dessas três aparece como Personalizado e é mantido), o Modelo rápido (vazio por padrão: a tela avisa "sem modelo rápido: perguntas simples vão para o cérebro" e oferece escolher um da lista do OpenRouter) e o teto por dia em dólares (padrão US$ 0,10, contando o Jev e o modelo rápido juntos; passou do teto, o roteador pausa até o dia seguinte). A tela mostra o gasto de hoje e as últimas decisões só em código, sem o texto dos pedidos.

## Limites e segurança

Qualquer que seja o cérebro, ele só lista, lê e roda as skills instaladas (página skills); instalar, atualizar e aprovar skill nunca são ferramentas dele, e o texto de uma skill é tratado como dado, não como ordem.

A chave é guardada cifrada pelo cofre do sistema, nunca aparece depois de salva e não vai para conversa, histórico, log nem backup. Para usá-la de novo em outro computador, cole-a de novo.

No Personalizado, a chave fica presa ao endereço em que foi salva: se você mudar o endereço para outro site, a chave é apagada e o Jarbas pede a chave de novo. Endereços https que apontam direto para uma rede privada (como 192.168.x.x ou 10.x.x.x) são recusados; para um servidor no seu computador use http://localhost.

Roteador (Jev): ao ligar, o texto de cada pedido é enviado ao OpenRouter, e numa resposta rápida as últimas mensagens da conversa também. Ele só pode aumentar a cautela, nunca diminuir: se achar o pedido de alto risco (apagar, enviar, publicar, gastar, mexer na segurança), naquele turno o Jarbas age como no nível "perguntar", sem rodar ferramenta só pela autonomia e pedindo cartão também para as Conexões em "sempre permitir" (no cérebro por API; o Claude aplica essa lista por conta própria). Ação destrutiva continua só por clique e o nível de autonomia que você escolheu nunca muda. Qualquer falha, demora acima de 1,5 segundo, falta de chave ou teto atingido e o pedido segue direto ao cérebro, como se o roteador estivesse desligado.

Nunca há troca automática durante o uso: sem chave, com chave recusada ou sem crédito, o Jarbas avisa e não cai para outro cérebro.

O Jarbas também **não aceita** um cérebro por API incompleto: o daemon recusa trocar para um provedor sem modelo ou sem chave salva, com o motivo em uma frase. A única "volta para o Claude" é um reparo, não uma troca: se ao iniciar o Jarbas achar guardado um cérebro por API sem modelo (ou, no Personalizado, sem endereço), ele volta uma vez para o Claude, registra o reparo no histórico (só com um código) e mostra a linha "O cérebro voltou para o Claude: faltava o modelo do OpenRouter". A chave não conta nesse reparo, porque ela só chega depois que o app conecta; sem chave, o erro "falta a chave" aparece no primeiro envio. Quando um cérebro não consegue iniciar, o histórico guarda a falha de início só com um código curto, sem texto.

No cérebro por API, as Conexões e o navegador próprio do Jarbas (inclusive o controle do computador) funcionam como no Claude, com os mesmos cartões, as mesmas ferramentas em "sempre permitir" e o mesmo clique para ações finais. Duas diferenças: o print da tela não chega ao modelo (ele lê só a lista de elementos e os textos), e o que a conversa e as ferramentas devolvem (textos de páginas, de serviços conectados) vai para o provedor que você escolheu.

As travas e as confirmações são as mesmas em qualquer cérebro: tudo passa pelas ferramentas do Jarbas, com os mesmos cartões, o mesmo nível de autonomia e o mesmo registro.

Trocar do Claude para uma API (ou o contrário) começa uma conversa nova do cérebro; a memória do Jarbas continua. Entre duas APIs a conversa segue, e por isso vai para o novo provedor. Ao voltar para o Claude, a conversa guardada da API é apagada na hora. Se você remover a chave no meio de uma resposta, essa resposta termina e o aviso vem na seguinte.

## Perguntas frequentes

**Qual é o melhor?** Para o dia a dia, o Sonnet. O Opus pensa melhor em tarefas longas, mas demora mais para começar a falar.

**O modelo da API precisa de algo especial?** Precisa aceitar ferramentas. Se o Testar avisar que pode não aceitar, o Jarbas até responde, mas pode não conseguir agir.

**Por que o cérebro não responde e aparece um aviso fixo no alto da conversa?** O envio foi recusado por um problema de configuração (sem chave, sem modelo, chave recusada, Claude sem login). O aviso é um só, não uma bolha por tentativa, e traz o botão **Abrir Cérebro**; o texto continua no campo. Falhas passageiras (tempo esgotado, provedor fora do ar) aparecem como "não enviado" e, a partir de duas, agrupadas em "N mensagens não enviadas" com **Reenviar**, que manda de novo na ordem.

**Posso usar sem chave?** Só em um servidor no próprio computador. Nos provedores da internet a chave é obrigatória.
