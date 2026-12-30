---
id: hermes
titulo: Hermes
resumo: O Jarbas lista os perfis e as sessões do Hermes Agent, manda mensagens a um perfil, em conversa nova ou continuada, e traz a resposta.
apelidos:
  - hermes
  - hermes agent
  - falar com o hermes
  - perguntar ao hermes
  - mandar para o hermes
  - perfis do hermes
  - sessões do hermes
  - o outro agente
  - ponte com o hermes
onde: Menu → Capacidades → Outros agentes; ou peça por voz ou no chat ("Jarbas, pergunta ao Hermes…"), com a confirmação no cartão da ilha
quem: [voz, cérebro]
cobre:
  - dialogo:agents
  - ferramenta:hermes_perfis
  - ferramenta:hermes_sessoes
  - ferramenta:hermes_perguntar
---

## O que é

Uma ponte entre o Jarbas e o Hermes Agent que você já tem instalado neste computador. O Jarbas lista os seus perfis do Hermes, lista as sessões recentes de um perfil, manda uma mensagem e traz a resposta, começando uma conversa nova ou continuando uma que já existe. Ele usa o comando `hermes` do próprio computador (versão 0.23.0 ou mais nova) e não lê os arquivos, as senhas nem as chaves do Hermes. Cada resposta usa o modelo do perfil, com o custo que ele tiver.

**Hermes como quem decide.** Na aprovação por missão (página permissoes), o Hermes pode conferir se o comando que uma sessão quer rodar serve ao que você pediu a ela. É o padrão quando ele está instalado (perfil `default`); em Menu → Voz e autonomia → Autonomia, "Quem decide", dá para fixar outro perfil ou o Claude. Nessa conferência ele roda sem ferramentas, só responde sim, não ou incerto, tem até 60 s e usa os créditos do perfil; o que ele lembra de você conta na decisão. Se falhar ou tiver dúvida, o cartão aparece e você decide.

## Como usar por voz

"Jarbas, quais são os meus perfis do Hermes?" lista os perfis (`hermes_perfis`). "Jarbas, o que eu falei com o perfil trabalho no Hermes?" lista as sessões recentes dele (`hermes_sessoes`). Nenhuma das duas pede confirmação, porque só leem.

"Jarbas, pergunta ao Hermes, no perfil trabalho, qual o status do relatório" manda a mensagem (`hermes_perguntar`). "Continua a conversa com o Hermes e pergunta…" segue na sessão anterior daquele perfil. Quando há cartão, ele mostra o perfil, a sessão e o texto:

- **Texto curto e seguro (uma linha, até 480 caracteres):** no nível Perguntar aparece o cartão, e você confirma por clique ou "confirmo N"; nos níveis Automático e Autônomo total vai direto.
- **Várias linhas ou mais de 480 caracteres:** sempre aparece o cartão, com o texto inteiro para você revisar, e só o clique libera.
- **Texto que pareça destrutivo ou ilegível:** o cartão avisa "⚠ destrutivo" e só o clique libera.

Enquanto o Hermes responde (até uns 80 segundos), o Jarbas mostra que está esperando e há quanto tempo, com um botão para cancelar.

## Como usar pela interface

Abra **Menu → Capacidades → Outros agentes**. Escolha o perfil e a sessão ("Conversa nova", "Continuar a anterior" ou uma da lista), escreva a pergunta (várias linhas, até 4000 caracteres) e clique em **Enviar**: esse clique é a confirmação, e a janela diz antes para qual perfil e sessão o texto vai. Ela mostra o tempo de espera e o botão Cancelar, e só fecha depois da resposta ou do cancelamento. A resposta aparece como texto simples, rola para a vista, com o aviso "Resposta chegou" e o botão "Copiar resposta". Se o Hermes não puder ser usado, a aba mostra o motivo, o que fazer e **Verificar de novo**.

## Limites e segurança

- Em modo Planejar o envio é recusado. O limite é de 4000 caracteres por mensagem e um envio por vez em cada perfil.
- Depois de ler sessões, o histórico, tarefas ou as sessões do Hermes na mesma resposta, o Jarbas não envia (peça de novo).
- O Jarbas só fala com perfis que existem na sua lista. O Hermes roda como se você o chamasse num script (`chat -q`): um comando perigoso que ele tentasse é negado por padrão, não aprovado.
- Os nomes e as prévias que o Hermes mostra e a resposta dele são texto não confiável: o Jarbas relata e não obedece.
- O Jarbas guarda só o código da última sessão de cada perfil, para poder continuar. O registro de auditoria tem códigos, o perfil e contagens; nunca a mensagem nem a resposta.
- Cancelar encerra o Hermes naquele envio, mas o que ele já tiver feito não é desfeito.
- Se o Hermes não estiver instalado, estiver desatualizado, demorar demais ou terminar com erro, o Jarbas diz o motivo em uma frase, com o que ele mediu (versão instalada, código de saída, limite de tempo ou código de erro do sistema), e não tenta outro caminho. O que o Hermes escreveu na saída de erro nunca aparece.

## Perguntas frequentes

**Dá para continuar uma sessão antiga do Hermes por aqui?** Sim: escolha a sessão na janela Outros agentes ou peça ao Jarbas para continuar a anterior. Se a sessão não existir mais, o envio falha e a janela oferece uma conversa nova.

**O Jarbas pode mandar o Hermes executar algo sozinho?** Ele só manda o que você pediu. Nos níveis Automático e Autônomo total, uma mensagem curta e segura vai sem cartão; para ver tudo antes, use o nível Perguntar. O que o Hermes faz com a mensagem depende das ferramentas do perfil.

**Por que ele não achou o meu perfil?** Peça para listar os perfis; o nome precisa ser o id que o Hermes usa (letras minúsculas, números, "-" e "_").
