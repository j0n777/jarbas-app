---
id: grok-bot
titulo: Grok Bot
resumo: O Jarbas manda uma mensagem à rotina do Grok Bot que você configurou, sempre com o cartão de confirmação, e mostra a resposta se você montar o retorno.
apelidos:
  - grok
  - grok bot
  - falar com o grok
  - mandar para o grok
  - perguntar ao grok bot
  - rotina do grok
  - webhook do grok
  - ponte com o grok
onde: Menu → Capacidades → Outros agentes → Grok Bot
quem: [interface, voz, cérebro]
cobre:
  - ferramenta:grok_enviar
  - ferramenta:grok_respostas
---

## O que é

Uma ponte opcional para o Grok Bot, pelo webhook oficial das rotinas dele. O Jarbas manda o seu texto para o endereço da rotina e o Grok Bot começa uma execução. O aceite quer dizer só que ela **começou**: a resposta aparece no chat do Grok Bot, e volta para o Jarbas apenas se você montar o retorno (abaixo). Vem desligada.

## Como usar por voz

"Jarbas, manda para o Grok Bot: resume as notícias de hoje" faz o Jarbas montar o envio (`grok_enviar`) e mostrar o cartão com o texto e o servidor de destino. Nada sai antes da sua confirmação. "Jarbas, o Grok Bot já respondeu?" consulta os retornos guardados (`grok_respostas`), sem cartão, porque só lê.

## Como usar pela interface

1. No Grok Bot, crie uma rotina com gatilho de webhook e copie o endereço e a chave.
2. No Jarbas, abra **Menu → Capacidades → Outros agentes → Grok Bot**, em **Configuração** cole o endereço da rotina, depois a chave, e ligue a ponte. A tela diz qual passo ainda falta.
3. Escreva a mensagem e clique em Enviar. Na tela, o clique em Enviar já é a sua confirmação. Com tudo configurado, a mensagem vem primeiro e a Configuração fica recolhida. **Remover chave** pede um segundo clique ("Confirmar: apagar").

**Retorno da resposta (opcional, avançado).** O webhook não devolve a resposta sozinho. Se você tiver um endereço https público (um túnel seu) apontando para uma porta deste computador, informe a porta e o endereço. O Jarbas manda junto um endereço de retorno de uso único, e a instrução da rotina precisa mandar o Grok Bot enviar a resposta para ele. O Jarbas não cria o túnel.

## Limites e segurança

- Pela voz ou pelo chat, o envio **sempre** mostra o cartão, em qualquer nível de autonomia, porque o texto sai deste computador. No modo Planejar é recusado.
- Até 4000 caracteres, com várias linhas. Texto com quebra de linha, maior que 480 ou que pareça destrutivo só é liberado pelo clique.
- Depois de ler conteúdo não confiável na mesma resposta, o Jarbas não envia: peça de novo.
- A chave é cifrada pelo cofre do sistema, nunca volta para a tela e vale só para o servidor em que foi cadastrada: se você trocar o endereço, a chave é apagada.
- Só endereços https públicos, sem redirecionamento. O retorno escuta apenas neste computador e aceita cada resposta uma única vez.
- A resposta é texto não confiável: o Jarbas relata e não obedece. As respostas ficam só na memória e somem quando o Jarbas fecha.
- A auditoria guarda códigos e contagens; nunca o texto, a resposta, o endereço ou a chave.
- Se o envio falhar por tempo ou rede, a execução pode ter começado mesmo assim. O Jarbas não repete sozinho; confira no chat do Grok Bot.

## Perguntas frequentes

**O Grok Bot pode usar o Jarbas?** Não. O Grok Bot só conecta a servidores MCP remotos com endereço público, e o Jarbas não abre nenhuma porta para a internet (o acesso pelo celular fica dentro da sua rede Tailscale). É uma escolha de segurança: aberto, ele daria acesso às suas sessões e ao seu computador.

**Cancelei o envio. Ele parou?** O Jarbas para de esperar, mas a execução pode já ter começado do outro lado.

**Por que a resposta não aparece aqui?** Porque o retorno não está montado ou a rotina não manda a resposta para o endereço de retorno. Ela continua no chat do Grok Bot.
