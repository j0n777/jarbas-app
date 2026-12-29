---
id: problemas
titulo: Problemas comuns e o que fazer
resumo: Mensagens de erro frequentes (Claude não logado, limite de uso, voz indisponível, sessão que não inicia, backup recusado) e como resolver.
apelidos:
  - erro
  - não funciona
  - deu problema
  - claude não está logado
  - limite de uso
  - voz indisponível
  - a sessão não iniciou
  - o jarbas não responde
  - o jarbas travou
  - motor parou
  - o jarbas não está conectado
onde: Depende do problema; veja cada item abaixo
quem: [interface, voz, cérebro]
cobre:
  - tela:Mensagens de erro
---

## O que é

Uma lista dos problemas que o próprio app descreve, com o passo seguinte. Os textos entre aspas são as mensagens exatas mostradas.

## Como usar por voz

Se o Jarbas falar "não entendi, repete?" ou mostrar "não enviado", a transcrição falhou ou a mensagem não chegou: diga de novo. O estado de erro da voz sai sozinho quando o próximo envio funciona ou quando o cérebro volta a trabalhar. Se ele não responde, veja o estado em Menu → Voz e autonomia → Voz.

## Como usar pela interface

- **"Claude não está logado: rode `claude` e use /login"**: o cérebro usa o Claude Code. Abra um terminal, rode `claude` e faça o login.
- **"escolha o modelo…"**, **"falta a chave da API…"**, **"salve a chave do … antes de usar este cérebro"** (cérebro por API): falta o modelo ou a chave. Abra Menu → Capacidades → Cérebro (o aviso na conversa tem o botão "Abrir Cérebro"), escolha o modelo, salve a chave e toque em "Usar este cérebro".
- **"chave da API recusada: confira a chave em Menu → Capacidades → Cérebro"**: o provedor não aceitou a chave; cole a certa. **"sem crédito na conta do provedor"**: adicione crédito no provedor ou escolha outro cérebro. **"limite de uso do provedor atingido"** e **"provedor indisponível"**: esperam passar; envie de novo em instantes.
- **"endereço inválido…"**, **"endereço não encontrado no provedor"**, **"modelo não encontrado no provedor"**: confira o endereço (https://, ou http:// só no próprio computador) ou o id do modelo; o Testar mostra os que o provedor lista.
- **"O cérebro voltou para o Claude: faltava o modelo do OpenRouter"**: o Jarbas achou uma configuração incompleta ao iniciar e a corrigiu uma vez. Para usar a API de novo, escolha o modelo, salve a chave e toque em "Usar este cérebro".
- **"N mensagens não enviadas"** com o botão **Reenviar**: o cérebro ficou fora do ar por um instante; Reenviar manda as mensagens de novo, na ordem. Se o problema for de configuração, aparece um só aviso fixo no alto da conversa, com "Abrir Cérebro".
- **Roteador (Jev) sem modelo rápido**: "sem modelo rápido: perguntas simples vão para o cérebro". Não é erro; para respostas rápidas escolha um modelo da lista do OpenRouter em Menu → Capacidades → Cérebro. O Jev ligado sem a chave do OpenRouter, acima do teto do dia ou lento (mais de 1,5 s) manda o pedido ao cérebro como se estivesse desligado.
- **"limite de uso do Claude atingido; tente mais tarde"** ou **"Claude está sobrecarregado ou indisponível; tente de novo em instantes"**: vêm da conta do Claude, não do Jarbas.
- **"voz indisponível: baixe os motores"**: Menu → Voz e autonomia → Voz, tabela Motores de voz, botão "Baixar (tamanho)" nos itens que faltam. Se um item mostra "erro (baixe de novo)", baixe novamente; o arquivo é conferido por SHA-256.
- **"o motor de fala parou"** ou **"o áudio do microfone parou"**: botão "Reiniciar motores" em Voz → Geral → Avançado.
- **"microfone negado"**, **"dispositivo de áudio removido"**, **"nenhum dispositivo de áudio funcionou; use reiniciar"**: confira a permissão do microfone do sistema e o campo Microfone em Dispositivos; depois "Reiniciar motores".
- **"transcrição em CPU"**: aviso, não erro; a transcrição está mais lenta.
- **"A sessão não iniciou"**: veja a janela da sessão para o motivo; confira o projeto e o tipo.
- **"Escolha um projeto registrado."**: registre em Menu → Trabalho → Projetos (botão Adicionar projeto).
- **"o Jarbas não está conectado"**: o app perdeu o contato com o daemon; espere reconectar ou reinicie o app.
- **Pedido "expirou"**: pedidos sem resposta expiram em 4 minutos; peça de novo.
- **Backup recusado**: a mensagem diz o motivo, por exemplo "essa pasta não pode ser usada: escolha uma fora da pasta de dados, do perfil do app e do repositório" (página backup).
- **"Código inválido ou expirado."** no pareamento: gere um novo código (página pareamento).
- **Resumo da sessão externa falhou**: "o Claude está instalado e logado?"; confira também se a sessão não é grande demais.

## Limites e segurança

Mensagens de erro nunca incluem seus textos nem credenciais. Quando uma ação é recusada, o Jarbas explica o motivo em uma frase e não tenta de novo por outro caminho. Depois de muitas recusas seguidas ele fica bloqueado por cerca de um minuto.

## Perguntas frequentes

**O Jarbas ficou pensando e não responde.** Use "parar" no painel de conversa (ou diga "cancela") e tente de novo; se persistir, veja se o Claude está logado.

**Perdi o contato com uma sessão.** Veja o estado na lista Sessões da ilha: "erro", "parada" ou "concluída".

**Onde vejo o motivo de uma recusa?** O Jarbas explica no próprio retorno; a ação pode precisar de uma confirmação sua ou de um nível de autonomia maior (página autonomia).
