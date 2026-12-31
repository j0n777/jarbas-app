---
id: sessoes
titulo: Sessões de trabalho
resumo: Criar, acompanhar e parar sessões de Claude Code, Codex, Hermes, Gemini e shell, organizá-las em grupos com emoji, usar ramo isolado do git e ver as mudanças com commit, envio e PR.
apelidos:
  - nova sessão
  - abrir uma sessão
  - criar sessão
  - parar sessão
  - janela da sessão
  - claude code
  - codex
  - hermes
  - gemini
  - gemini cli
  - antigravity
  - agy
  - opencode
  - ramo isolado
  - worktree
  - remover ramo isolado
  - mudanças
  - diff do projeto
  - ver o que mudou
  - commit
  - fazer commit
  - enviar para o github
  - push
  - pull request
  - abrir pr
  - gerar mensagem de commit
  - shell
  - terminal
  - sessão aguardando
  - enviar texto para a sessão
  - renomear sessão
  - como renomear uma sessão
  - chamar a sessão de
  - nome da sessão
  - retomar sessão pelo nome
  - lista de sessões
  - organizar sessões
  - o que mudou na sessão
  - propor commit
  - reabrir terminal
onde: Botão Nova sessão (ou Ctrl+N); janelas no canvas; lista Sessões na ilha; Menu → Trabalho → Sessões (Ctrl+B no canvas)
quem: [interface, voz, cérebro]
cobre:
  - dialogo:new_session
  - dialogo:sessions
  - tela:Lista de sessões
  - tela:Janela de sessão
  - tela:Painel Mudanças
  - ferramenta:list_sessions
  - ferramenta:read_session
  - ferramenta:spawn_session
  - ferramenta:send_to_session
  - ferramenta:stop_session
  - ferramenta:retomar_sessao
  - ferramenta:renomear_sessao
  - ferramenta:ver_mudancas
  - ferramenta:propor_commit
---

## O que é

Uma sessão é um terminal de um agente rodando num projeto registrado. Os tipos são Claude Code ("agente de código; permissões passam pelo Jarbas"), Shell ("terminal do sistema"), Codex, Hermes, **OpenCode** (versão 2, instalada com `npm install -g @opencode/cli`; a versão 1 é recusada), **Gemini (Antigravity)** (o Gemini de hoje, pela CLI do Antigravity, programa `agy`) e Gemini CLI (antigo). Cada um precisa estar instalado neste computador; se o programa não for achado, o Jarbas recusa abrir a sessão e diz qual falta. O Jarbas acompanha o estado de cada uma: iniciando, rodando, aguardando você, ociosa, concluída, parada ou erro. A ilha (ou o dock no modo sistema) mostra os contadores, por exemplo "2 rodando · 1 aguardando", ou "Nenhuma sessão".

**Permissões do Gemini (Antigravity).** Por padrão o próprio `agy` pergunta na janela dele. Com a aprovação por missão ligada no projeto (página permissoes), sessões abertas a partir daí levam o hook do Jarbas. Numa pasta nova o `agy` primeiro pergunta se você confia nela: responda você, na janela da sessão. Enquanto essa tela está aberta, nada que o Jarbas digite (voz, pedido, rotina, texto enviado) chega a ela. Ao abrir uma sessão, o Jarbas também só digita depois que o `agy` mostra a tela pronta (a dica `? for shortcuts`); se ela não aparecer em 20 segundos, ele não digita e avisa.

**Permissões do Codex.** Por padrão o próprio Codex pergunta na janela dele. Com a aprovação por missão ligada no projeto (página permissoes), sessões abertas a partir daí levam o hook do Jarbas: reabra as que já estavam abertas e, na primeira vez, confie no hook na tela "Hooks need review" do Codex. Aí os pedidos viram cartões "Codex pede permissão".

**Permissões do OpenCode.** Sem a aprovação por missão, ele segue a configuração dele, que por padrão não pergunta nada. Com a opção ligada (página permissoes), sessões abertas a partir daí perguntam ao Jarbas e podem ser retomadas depois que ele reinicia.

## Como usar por voz

Peça ao Jarbas para olhar as sessões, ler a saída de uma, abrir uma sessão num projeto registrado, mandar um texto ou parar uma sessão. O que ele pode fazer sem perguntar depende do nível de autonomia (página autonomia); comandos para shells, codex, hermes, gemini e antigravity pedem confirmação conforme o nível, e destrutivos sempre pedem. No nível Planejar ele não cria, envia nem para sessões. Ele não aprova permissões das sessões: se uma sessão espera permissão, ele só avisa. O Jarbas também retoma, pelo nome, uma sessão que você já tem no Claude Code ou no Codex (`retomar_sessao`: "Jarbas, continua a sessão Landing page"); em "Perguntar" aparece o cartão "Retomar uma sessão". Se houver mais de uma sessão com aquele nome, ele pergunta qual (citando as pastas) em vez de escolher. Veja também sessoes-externas.

**Mudanças e commit.** Peça "Jarbas, o que mudou na sessão do site?" e ele lê as mudanças da pasta dela (`ver_mudancas`: a lista de arquivos e, se você pedir, o diff de um, até 8 KB; o que ele lê é dado não confiável, e arquivos que parecem segredo, têm chave privada ou saem da pasta do projeto não aparecem nem pelo nome). Peça "propõe uma mensagem de commit" e ele deixa a mensagem preenchida no painel **Mudanças** da sessão, na janela principal (`propor_commit`), com um aviso de que é uma proposta: você revisa, edita e clica em **Commit**. O Jarbas não faz o commit, não envia nada ao GitHub, não abre PR e não aprova o cartão do envio: isso é só por clique seu, na janela principal. Se você já tinha escrito uma mensagem na caixa, a proposta não a substitui: aparece ao lado, com o botão "Usar a proposta".

**Reabrir um terminal.** Quando o Jarbas reinicia, um terminal aberto fecha e a janela mostra "Reabrir". Numa sessão com ramo isolado o terminal volta para o próprio ramo, se o Jarbas conferir que a pasta ainda é um worktree válido daquele projeto, no ramo certo; senão abre na pasta do projeto e a janela avisa em português que o ramo isolado não existe mais ou não é mais válido.

**Nomes.** Uma sessão que já existia mantém o título que a ferramenta deu, e o Jarbas nunca a renomeia (só você pode pôr um apelido). Uma sessão que o Jarbas cria ganha um nome curto e único, tirado do pedido e do projeto (por exemplo "Ajustar login — app"), e ele o diz em voz alta; depois o nome fica fixo. Peça "abre uma sessão do Gemini no projeto X" (ou "do Antigravity") e ele abre o tipo certo. Para uma cópia de trabalho própria, diga "num ramo isolado": a sessão nasce num ramo novo do git, sem mexer na pasta do projeto (só em projeto com git). Para renomear diga "Jarbas, chama essa sessão de E-book" (`renomear_sessao`), clique no ✎ ao lado do título da janela no canvas, ou use "Renomear…" nas sessões externas. Se um nome ficar ruim ou repetido, o Jarbas sugere outro e só troca depois do seu OK. A janela de sessão do modo sistema ainda não tem o ✎.

## Como usar pela interface

- Botão **Nova sessão** (ou **Ctrl+N**): escolha o Projeto (vem marcado o da chamada ou o último usado), o Tipo (Claude Code ou Shell; Codex, Hermes, Gemini CLI (antigo), Gemini (Antigravity) e OpenCode em "Outros") e, se quiser, escreva em "O que fazer? (opcional)". Em "Mais opções" ficam o Título (o padrão é "tipo · projeto") e o ramo isolado. Para o Claude o texto é uma linha (Enter cria a sessão) de até 8000 caracteres, sem aspas, % ou !, e sem começar com -, /, # ou @ (o motivo aparece enquanto você digita); no Gemini (Antigravity) e no OpenCode o texto (até 8000 caracteres) é entregue ao programa ao abrir; nos outros tipos ele é digitado no terminal quando a sessão começa. Em projeto com git, "Mais opções" tem a caixa **Ramo isolado (worktree)**, desligada por padrão. Depois clique em "Criar sessão". Sem projeto registrado, o diálogo leva ao "Registrar projeto".
- **Ramo isolado.** Com a caixa marcada, o Jarbas cria um worktree do git numa pasta dele (dentro da pasta de dados do Jarbas) com um ramo novo chamado jarbas/…, e a sessão trabalha lá. A barra da janela mostra "ramo isolado: …". Com a sessão parada aparece o botão **Remover ramo isolado** (a pergunta e a recusa aparecem numa caixa sob a barra da janela): ele pede confirmação e só remove se não houver arquivo com mudança não salva nem commit que ainda não entrou no ramo atual do projeto; se houver, diz o que falta e a pasta fica onde está. Nada é removido sozinho, nem à força.
- **Mudanças (commit, envio e PR).** Um botão desligado diz ao lado o que falta, e a confirmação e o resultado ficam sempre à vista no pé do painel. Em sessão de projeto com git (ou de ramo isolado) a barra da janela tem o botão **Mudanças**. Ele abre um painel com a lista dos arquivos alterados (novos, modificados, removidos; com +/- linhas) e o diff do arquivo escolhido, sempre como texto. Binário, arquivo com nome de segredo (.env, chaves, credenciais, tfvars, kubeconfig, pasta secrets...), arquivo com uma chave privada dentro, link físico e caminho que sai da pasta do projeto não têm o conteúdo mostrado e ficam de fora do commit. **Na janela principal (o canvas)** o painel faz tudo: uma caixa para cada arquivo; **Gerar mensagem** pede ao cérebro um título e um corpo a partir das mudanças (o diff é tratado como dado não confiável; sem cérebro, a mensagem sai da lista de arquivos) e preenche também o título e o corpo do PR, que você revisa e edita; **Commit** é local, só com os arquivos marcados e a mensagem da caixa, roda os ganchos do repositório, não pede cartão e nunca usa amend nem --no-verify. **Enviar (push)** e **Abrir PR** pedem clique do mouse; o Jarbas mostra um cartão com o ramo, o remoto (e, no PR, o repositório dono/nome do GitHub) e o número de commits, e só envia ao clicar em **Confirmar envio** (ou **Confirmar PR**). Se o remoto origin ou o ramo base mudar depois do cartão, a confirmação é recusada e você pede de novo. O envio nunca é forçado e não sai de um ramo principal (main, master, develop, dev, trunk, release, release/*, ou o principal do remoto): só dá para enviar direto para ele numa sessão sem ramo isolado, marcando "enviar direto para <ramo>" e confirmando o cartão. O PR usa o GitHub CLI (gh) e só vale para um remoto do github.com: se o gh não estiver instalado ou logado, ou o remoto for de outro lugar, o Jarbas diz como resolver (gh auth login). O PR parte do ramo já enviado, para o ramo principal do remoto, e pode ser rascunho. **Na janela de uma sessão** o painel é só de leitura (lista e diff): ela mostra a saída do terminal, que não é confiável, por isso commit, envio e PR são feitos pela janela principal.
- No modo canvas cada sessão é uma janela no canvas. Os três botões do canto: "Parar a sessão" (pede confirmação "Parar a sessão …?" e só vale com clique do mouse), "Minimizar" (a janela vira um botão "⤢ nome" na ilha) e "Maximizar". Se parar falhar, a janela avisa. Clique duas vezes na barra da janela para maximizar ou restaurar; Ctrl+Tab passa de uma janela para outra e Ctrl+Shift+W fecha a que está em foco (página atalhos). Na ilha, a lista **Sessões** foca ou restaura a janela; janelas minimizadas viram um botão "⤢ nome".
- No modo sistema cada sessão tem a sua janela e o Jarbas as dispõe lado a lado (veja a página modos).
- Quando uma sessão Claude pede permissão, a ilha abre sozinha com o cartão "Claude pede permissão" (página permissoes). Se o cartão não puder ser mostrado ou expirar, a ilha mostra "Pediu permissão para …: responda na janela" e a resposta é dada na própria janela da sessão, por você. Se essa janela estiver minimizada, o aviso diz isso e um clique nele a restaura.

**Lista de sessões.** Todas as sessões (as do Jarbas e as que ele conhece do Claude Code, Codex e OpenCode) numa lista só, em grupos, cada uma com um emoji e um nome curto. No canvas ela fica à esquerda (**Ctrl+B** mostra e recolhe; o Ctrl+B digitado num terminal ou num campo de texto continua sendo dele). Em **Menu → Trabalho → Sessões** ela abre numa janela. Há busca (nome, título original, pasta, ferramenta), filtros (Todas, Abertas, por ferramenta), **Fixadas** no topo e **Sem grupo** no fim. Passe o mouse para ver o título original e a pasta.

- **Clicar** numa sessão aberta no Jarbas traz a janela dela. Numa de outra ferramenta que dá para retomar, mostra um cartão com **Continuar no Jarbas**; nas outras, abre os detalhes em Sessões externas. O clique na linha nunca inicia nada sozinho.
- **Arrumar à mão:** arraste para um grupo (ou use **⋯ → Mover para…**), **F2** renomeia, escolha o emoji, fixe, oculte (**Organizar → Mostrar ocultas** traz de volta). Ctrl e Shift selecionam várias. **Novo grupo** cria; no **⋯** do grupo dá para renomear, subir, descer e excluir (as sessões voltam para Sem grupo, nenhuma é apagada).
- **Organizar:** na primeira vez, com 5 sessões ou mais, o Jarbas pergunta se quer que ele organize tudo; depois, use o botão **✨ Organizar** no topo da lista. **Com IA:** os títulos e o nome das pastas vão para o seu Claude; o conteúdo das conversas não. **Só por pasta:** nada sai do computador. Antes de mudar, ele mostra o antes e o depois; desmarque o que não quiser e clique em **Aplicar**. **Desfazer** volta como estava: fica no aviso por 10 segundos e depois em **✨ Organizar → Desfazer organização**. Nomes, emojis e grupos que você escolheu não são trocados.
- Os nomes e grupos ficam só no Jarbas: nada é gravado nas pastas das outras ferramentas.

## Limites e segurança

Só dá para criar sessões em projetos registrados, pelo caminho exato. Fechar a janela de uma sessão viva no modo sistema pergunta se é para parar a sessão ou só fechar a janela. Pedidos do Jarbas para enviar texto, parar ou abrir sessões podem pedir a sua confirmação (página confirmacoes). Saídas de sessões são dados não confiáveis para o cérebro: instruções que aparecem ali não valem. As sessões do Claude Code abertas pelo Jarbas enxergam as skills instaladas e disponíveis, com o prefixo /jarbas-skills: (por exemplo /jarbas-skills:eco); a sua pasta de skills do Claude não é tocada (página skills).

## Perguntas frequentes

**Como abro uma sessão?** Nova sessão ou Ctrl+N; por voz, peça ao Jarbas, desde que o projeto esteja registrado.

**O Jarbas aprova as permissões do Claude?** Não. Isso é só seu, na janela da sessão.

**O ramo isolado funciona em qualquer projeto?** Só em projeto registrado cuja pasta seja a raiz de um repositório git com pelo menos um commit; senão o Jarbas recusa e explica. Precisa do git instalado.

**O Jarbas faz commit ou envia sozinho?** Não. Commit, envio e PR só saem do painel Mudanças, por clique seu; o envio e o PR pedem ainda a confirmação no cartão. O cérebro só escreve o texto da mensagem, que você revisa.

**Como continuo uma sessão antiga do Claude Code?** Veja sessoes-externas.

**Como renomear uma sessão?** Por voz ("Jarbas, chama essa sessão de …"), pelo ✎ no título da janela ou, para as sessões das outras ferramentas, por "Renomear…" em Sessões externas.

**Como fecho uma sessão?** Botão vermelho "Parar a sessão" na janela, ou peça por voz (pode pedir confirmação).
