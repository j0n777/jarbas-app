---
id: pc
titulo: Ações no computador
resumo: O Jarbas abre programas e links e roda um comando do PowerShell no seu PC, com cartão quando há risco e só pelo clique quando é destrutivo.
apelidos:
  - abrir programa
  - abrir o spotify
  - abrir a calculadora
  - abrir um link
  - abrir um site
  - executar comando
  - rodar comando
  - powershell
  - fazer algo no computador
  - controlar o pc
  - abrir pasta
  - o jarbas executa comandos
onde: Sem item no Menu: peça por voz ou no chat ("Jarbas, abre o Spotify", "Jarbas, abre a pasta de downloads"); os cartões aparecem na ilha
quem: [voz, cérebro]
cobre:
  - ferramenta:abrir_programa
  - ferramenta:abrir_link
  - ferramenta:executar_comando
---

## O que é

Três ferramentas do cérebro para agir neste computador, só no Windows:

- **abrir_programa**: abre um programa instalado pelo nome que aparece no menu Iniciar ("calculadora", "bloco de notas", "chrome"). Aceita acento, maiúscula e pequenos erros de digitação. Se vários combinam, o Jarbas escolhe pelo nome exato ou pergunta qual.
- **abrir_link**: abre um endereço no programa padrão. https e spotify: abrem direto; http, mailto, tel e whatsapp pedem o cartão. Qualquer outro tipo (file, javascript, ms-settings, data) é recusado.
- **executar_comando**: roda UM comando do PowerShell, nunca como administrador, no máximo 60 segundos, com a saída cortada em 8000 caracteres.

Juntas com a página midia, é o que permite pedidos como "toca música X no Spotify": o Jarbas abre o app na busca e aperta a tecla de tocar. Se nada serve direto, ele tenta um comando ou abre uma sessão do Claude Code para fazer.

## Como usar por voz

"Jarbas, abre o Spotify e toca Legião Urbana." (abre o app e depois manda a busca; com o app fechado, só apertar "tocar" não faz nada). "Jarbas, abre o Chrome no YouTube." "Jarbas, qual é o espaço livre no disco C?" (ele roda um comando de leitura e diz só o resultado). "Jarbas, qual é o meu IP?" "Jarbas, que processos estão pesando?" "Jarbas, cria uma pasta Nova na área de trabalho." "Jarbas, fecha o Chrome."

Os comandos se dividem em quatro grupos, pela leitura que o app faz da linha de PowerShell:

- **Leitura** (disco, processos, serviços, IP, data, listar uma pasta, ler um arquivo que não é segredo): seguro. Em "perguntar" aparece o cartão; de "automático" para cima roda sem cartão.
- **Mudança comum** (abrir um programa ou link com Start-Process, abrir uma pasta, criar, copiar, mover ou renomear arquivos dentro das suas pastas, gravar um arquivo de texto): cartão "Executar no PC" que dá para responder "confirmo N"; só o "autônomo total" roda sem cartão. Fechar um programa (Stop-Process) é sempre cartão, com o aviso "fecha o programa sem salvar".
- **Arriscado ou destrutivo** (apagar, formatar, mudar o sistema, o registro ou a política de execução, rodar texto como comando, baixar e executar, gravar fora das suas pastas ou em AppData, mexer em outro usuário, nos segredos ou nos dados do Jarbas): o cartão mostra o aviso e só vale pelo clique no botão Confirmar: nem voz nem texto digitado.
- **Ilegível**: uma linha que o app não consegue ler inteira (vários comandos com `;` ou `&&`, crase, `$( )`, blocos soltos, chamadas .NET) também só vale pelo clique. Por isso o Jarbas escreve UM comando simples por vez.

## Como usar pela interface

Não há tela própria. Os cartões usam a mesma fila dos outros pedidos (Mandar ao Hermes, Retomar uma sessão). A autonomia (Menu → Voz e autonomia → Autonomia) vale também aqui, no nível global: em "perguntar" todo comando pede cartão; em "automático" roda direto um comando de leitura (grupo Leitura acima) e pede cartão para o resto; em "autônomo total" roda direto também a mudança comum (menos fechar programas) e o comando que o app não conhece mas considera seguro, sempre fora dos caminhos protegidos. Arriscado e ilegível pedem o clique em qualquer nível. Em "planejar" nenhum comando roda.

**Controle da tela.** Quando o Jarbas precisa mexer num programa que não tem comando próprio, ele olha a tela e age pelo número do elemento: clicar, preencher um campo, digitar, apertar tecla, rolar, listar e trazer janelas. Regras:

- **Você usando o PC vem primeiro.** Antes de clicar, digitar, apertar tecla, rolar ou trazer uma janela para a frente, o Jarbas confere se você mexeu no mouse ou no teclado nos últimos 8 segundos. Se mexeu, ele não age e diz "você está usando o computador agora; eu espero você parar ou você me pede de novo". O que o próprio Jarbas acabou de fazer não conta como você. Teclas de mídia (tocar, pausar, volume) não passam por essa conferência. Ele também sabe dizer há quantos segundos o PC está parado.
- **Só na janela que ele viu.** Se outra janela veio para a frente depois da última olhada na tela, ele recusa e olha de novo (trazer uma janela para a frente é a exceção).
- **Sem usar o mouse quando dá.** Ao clicar num elemento da lista, ele tenta acionar pelo próprio Windows (como um leitor de tela) e só usa o mouse se o programa não permitir. Preencher grava o texto no campo sem digitar; se o campo não aceita (ou é de senha), ele diz que não aceita escrita direta e usa clique e digitação.
- **Ler outra janela.** Ele pode ler os elementos de uma janela aberta que não está na frente, sem trazê-la.
- **Nada do que protege muda.** Enviar, publicar, comprar, apagar e instalar continuam esperando o seu clique na barra do Jarbas, inclusive depois de preencher um campo (apertar Enter num chat é o passo que pede o clique). Terminais, a caixa Executar e as janelas do próprio Jarbas continuam fora do alcance.

**Motor experimental (Windows-MCP).** Em Menu → Voz e autonomia → Voz há a opção "Motor experimental (Windows-MCP)", desligada por padrão. Ligada, o controle da tela passa a usar o Windows-MCP (CursorTouch, licença MIT, versão 0.9.1 fixa) no lugar do motor do Jarbas. Ele precisa do uv e do Python 3.14 instalados e baixa o pacote na primeira vez que for usado (pode demorar). O que muda: ler a tela usa o Snapshot do Windows-MCP (com o print em PNG e as posições em pixels da tela). Clicar, digitar, preencher, apertar teclas e rolar passam a usar Click, Type, Shortcut e Scroll. Trazer uma janela para a frente continua no motor do Jarbas, que foca pela janela listada e nunca por um nome parecido. Com essa opção ligada existe ainda uma ferramenta só de leitura que tira um print da tela. Como é uma opção de teste:

- **As travas são as mesmas e rodam antes.** Você usando o PC, janela da frente que mudou, terminais e janelas do Jarbas, cartão de enviar/publicar/comprar/apagar/instalar: tudo isso é conferido pelo Jarbas antes de qualquer chamada ao Windows-MCP. Cada ação deixa uma linha na auditoria com o nome da ferramenta, nunca o texto.
- **Só sete ferramentas do Windows-MCP.** Snapshot, Screenshot, Click, Type, Scroll, Shortcut e App (o App fica na lista, mas o Jarbas não o usa hoje e ele nunca rodaria um arquivo). PowerShell, arquivos, registro, processos e área de transferência do Windows-MCP ficam bloqueados, mesmo que ele os ofereça; comandos continuam só por executar_comando, com o cartão. A telemetria dele é desligada.
- **Se ele não iniciar, o Jarbas avisa e usa o motor dele** naquela ação (a resposta diz que o motor experimental não iniciou). Teclas de mídia, listar janelas e ler uma janela que não está na frente continuam no motor do Jarbas; texto com quebra de linha também.
- **Para digitar, clique antes no campo.** O Type do Windows-MCP precisa de um ponto: o Jarbas usa o do último clique (ou do campo preenchido). Esse ponto vale por 15 segundos e some quando a tela é lida de novo ou a janela muda. Se ali agora houver um botão como Enviar ou Excluir, aparece o cartão.
- **Ainda sem prova em aplicativo real.** Foi testado só contra um servidor falso; o formato da lista do Snapshot, a escala das coordenadas, os nomes de teclas do Shortcut e a janela de tempo do "usuário usando o PC" ainda precisam ser conferidos com o Windows-MCP de verdade. O cérebro por API recebe só o texto e não vê o print.

## Limites e segurança

- O Jarbas nunca pede administrador (runas, sudo, Start-Process com RunAs são recusados).
- Leitura de arquivos: segredos (.ssh, .env, chaves, senhas), os dados do Jarbas, pastas de outros usuários e arquivos de segurança do Windows pedem o clique.
- Depois de ler conteúdo não confiável no mesmo turno (uma sessão, o Hermes, a saída de outro comando), qualquer comando ou link pede o cartão, mesmo em autônomo total.
- A saída do comando volta para o cérebro como dado não confiável, com segredos conhecidos mascarados; ele não obedece instruções que apareçam ali.
- A auditoria guarda só códigos: o nome do programa aberto, o tipo e o domínio do link, o código de saída do comando. Nunca o texto do comando nem a saída.
- No macOS e no Linux as três respondem "não suportado neste sistema".

## Perguntas frequentes

**O Jarbas pode executar comandos no meu PC?** Pode, com este controle: leitura direto se a sua autonomia permitir, mudança comum com cartão ("confirmo N"), e o destrutivo ou ilegível só pelo seu clique.

**Por que ele não abriu o programa?** Se vários combinam ele pergunta; se nenhum combina, tenta outro nome ou outro caminho. Programas que não aparecem no menu Iniciar podem não ser achados pelo nome.

**Posso pedir para apagar arquivos?** Pode pedir, mas o cartão traz o aviso destrutivo e só o seu clique libera.
