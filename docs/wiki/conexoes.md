---
id: conexoes
titulo: Conexões (MCP)
resumo: Ligar serviços como o Google Agenda ao Jarbas por servidores MCP; ferramenta nova pede cartão, segredos ficam cifrados.
apelidos:
  - conexões
  - conectar o google agenda
  - servidor mcp
  - mcp
  - adicionar conexão
  - ferramentas externas
  - sempre permitir
  - conecta a casa inteligente
  - o mcp é
  - jarbas conecta sozinho
  - abrir a tela de conexões
onde: Menu → Capacidades → Conexões
quem: [interface, cérebro]
cobre:
  - dialogo:connections
  - ferramenta:propor_conexao
  - ferramenta:abrir_tela
---

## O que é

"Conexões" é onde você liga ao Jarbas os seus próprios servidores MCP (por exemplo o Google Agenda ou a casa inteligente). Depois de ligado, o Jarbas pode usar as ferramentas do serviço para resolver o que você pedir. Você registra uma conexão pelo diálogo, ou pede ao Jarbas que a registre (veja "Pedir ao Jarbas que conecte"): neste caso só entra com o seu clique num cartão, e as ferramentas dela continuam passando pelas mesmas regras.

## Como usar por voz

Peça normalmente ("Jarbas, o que tenho na agenda hoje?"). Se a ferramenta não estiver em "sempre permitir", o Jarbas fala que há um cartão: para uma ferramenta comum você pode dizer "confirmo N" (ou "recuso N"). Se o nome da ferramenta indicar apagar, enviar, publicar ou pagar, a voz nunca libera: só o clique no cartão.

### Pedir ao Jarbas que conecte

Se o seu pedido precisa de um serviço que ainda não está conectado ("liga a luz da sala"), o Jarbas não manda você caçar menus: pede só o endereço (algo como https://…/mcp) ou o comando do servidor MCP, por voz ou texto ("o MCP é https://…"). Com isso ele usa a ferramenta propor_conexao, e aparece um cartão "Conectar um serviço" com o nome e o endereço (ou o programa e os argumentos) **inteiros**, sem nada cortado. Para um programa local, o cartão diz que ele vai rodar neste PC.

- **Só o clique aprova**, em qualquer nível de autonomia (nem a voz, nem "confirmo N" digitado). No modo planejar o pedido é recusado.
- Se a conversa leu conteúdo não confiável (uma sessão, o histórico, uma página), o cartão traz um aviso; confirme só se foi você quem pediu.
- Ao confirmar, o Jarbas cadastra, testa e ativa a conexão e diz quais ferramentas ela tem. Se falhar, a conexão fica desativada e ele explica o motivo. As ferramentas novas valem a partir da sua próxima mensagem, e cada uma ainda pede o cartão dela (a menos que você marque "sempre permitir"): o Jarbas nunca marca isso.
- Se já existe uma conexão com o mesmo nome ou endereço, não há cartão: ele só diz o estado dela.
- O Jarbas nunca recebe token, senha ou chave. Se o servidor pedir uma credencial, a conexão fica desativada, o Jarbas abre esta tela nela com o campo Authorization e pede só esse dado: cole o valor (um token de acesso costuma ir no formato Bearer seguido do token), clique em Guardar, depois Testar e Ativar.
- Pelo mesmo caminho o Jarbas pode abrir qualquer tela dele para você (ferramenta abrir_tela: Conexões, Voz, Cérebro, Autonomia…) quando só você pode dar o passo; abrir uma tela não aprova nem muda nada.

## Como usar pela interface

1. Menu → Capacidades → Conexões → "Adicionar conexão" e escolha um modelo (como Google Agenda) ou "Personalizada".
2. Informe o nome. O tipo, o programa, as opções (uma por linha), o endereço e os nomes dos segredos ficam em **Avançado** (aberto na Personalizada). O que vai rodar neste PC, ou o endereço, aparece inteiro na tela. Clique em **Adicionar**. Tudo numa tela só: o Jarbas já testa a conexão e lista as ferramentas, com as de leitura (nomes como list, get, search) **já marcadas** em "sempre permitir". Se a conexão precisa de segredos, digite os valores e "Guardar", e "Testar" de novo.
3. Confira as marcas em "Ferramentas liberadas sem perguntar" (desmarque o que quiser com cartão) e o comando em "Detalhes" e clique em **Ativar**. O Jarbas reinicia o cérebro sozinho para carregar a mudança (a conversa continua). Marcar ou desmarcar ferramentas não trava o diálogo: cada marca vale na hora.

Uma conexão nova nasce desativada: adicionar e testar não ligam nada, só o **Ativar** liga. "Remover" e "Apagar" (de um segredo) pedem um segundo clique.

### Google Agenda e Gmail (só leitura)

O modelo usa o servidor livre workspace-mcp (PyPI, licença MIT), versão fixada 2.8.0, rodando pelo `uvx` com `--tools gmail calendar --read-only`. Ele só pede escopos de leitura e não tem ferramenta de enviar nem apagar. As chaves são de um cliente OAuth **seu**, no Google Cloud. O Jarbas não fala com servidor de terceiros.

Passos (os do Google só você faz):

1. Tenha o `uv` instalado (`uvx --version` no terminal).
2. Em console.cloud.google.com, crie um projeto (ex.: "jarbas-google").
3. Ative a **Gmail API** e a **Google Calendar API** (APIs e serviços → Biblioteca).
4. Configure a tela de consentimento OAuth:
   - tipo **Externo**, status "Em teste";
   - adicione o seu Gmail em **Usuários de teste**.
5. Em Escopos, adicione só os de leitura:
   - `gmail.readonly`;
   - `calendar.events.readonly`;
   - `calendar.calendarlist.readonly`.
6. Em Clientes, crie um cliente OAuth do tipo **Aplicativo para computador** e copie o ID e o segredo.
7. No Jarbas, abra Conexões e escolha o modelo "Google Agenda e Gmail (só leitura)":
   - clique em **Adicionar**;
   - cole os valores de `GOOGLE_OAUTH_CLIENT_ID` e `GOOGLE_OAUTH_CLIENT_SECRET`;
   - clique em **Guardar**, depois em **Testar** e, por fim, em **Ativar**.
8. Na primeira consulta ("Jarbas, o que tenho na agenda hoje?") abre o navegador para você autorizar. O aviso de "app não verificado" é esperado, porque o app é seu: clique em Avançado → continuar.

Ferramentas que começam com "get", "list" ou "search" e só citam mensagem ou e-mail contam como leitura. Qualquer ferramenta com verbo de envio (send) continua atrás do cartão por clique.

## Limites e segurança

- Toda chamada a uma ferramenta que não está em "sempre permitir" mostra o cartão "Usar conexão: ferramenta" com um resumo de uma linha do que será enviado. Recusar ou deixar expirar nega a chamada.
- Os segredos (chaves, tokens) são campos de senha só de escrita: depois de guardados, a tela mostra apenas "definido" ou "vazio". Ficam cifrados pelo Windows e o Jarbas nunca os vê; nenhum registro de auditoria guarda o texto do pedido nem o segredo.
- O programa de uma conexão local é um executável com argumentos, sem shell: scripts .cmd, .bat e .ps1 não são aceitos (aponte para o programa de verdade, como node.exe, e passe o script como argumento).
- As conexões valem nos dois cérebros, Claude e API, com os mesmos cartões. No cérebro por API o texto que a ferramenta devolve vai para o provedor escolhido.
- No cérebro Claude, se o Claude instalado não tiver a opção `--permission-prompt-tool`, nenhuma conexão é carregada: sem ela não há como pedir a sua confirmação a cada ferramenta. O diálogo pede para atualizar o Claude Code (o nome da opção fica em "Detalhes"). Isso não vale para o cérebro por API.

## Perguntas frequentes

**O Jarbas vê a minha senha ou o meu token?** Não. Só o programa da conexão recebe o segredo, no próprio ambiente dele.

**Posso deixar tudo liberado?** Só ferramenta por ferramenta, em "sempre permitir". Não existe liberar tudo de uma vez.
