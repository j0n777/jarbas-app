# Jarbas Desktop

Aplicativo desktop (Electron) do Jarbas: um canvas com janelas de terminal estilo macOS, uma ilha de notificações no topo e um dock com o reator do Jarbas e a conversa embaixo — ou, no [modo sistema](#modo-sistema), um dock no topo da tela, uma aura nas bordas e uma janela nativa por sessão.

## Como rodar

Na raiz do repositório:

```
pnpm desktop -- --data-dir <pasta>
```

`<pasta>` é a pasta de dados do Jarbas (banco, logs, credenciais). Para experimentar sem tocar nos seus dados reais, use uma pasta temporária. O app inicia e supervisiona o daemon (`jarbasd`) sozinho. Ao fechar, o app encerra **apenas o daemon que ele mesmo iniciou**; um Jarbas que já estava rodando (por exemplo, aberto por um console) continua rodando.

## Menu

A ilha (ao expandir) e o dock do modo sistema mostram só o essencial: as contagens, a autonomia, o microfone, **Nova sessão** e o botão **Menu** (☰). As contagens mostram só o que não é zero ("2 rodando · 1 aguardando"; sem sessões, "Nenhuma sessão"); o chip de autonomia só aparece fora do padrão (nível diferente de "Perguntar" ou projetos em "Autônomo total"); sem os motores de voz, o microfone vira um ícone de microfone cortado com um ponto de status (o texto completo fica na dica) e o Menu → Voz e autonomia → Voz ganha o aviso "baixe os motores". O resto fica no Menu, em cinco grupos (na ilha compacta o ☰ e o ＋ ficam sempre visíveis; **Ctrl+Shift+M** abre o Menu de qualquer lugar):

- **Trabalho**: Tarefas, Sessões externas, Projetos (abas Registrar e Regras).
- **Mente**: Memória (abas Memórias, Alma, Vault e Reflexões).
- **Capacidades**: Cérebro, Conexões, Skills, Rotinas.
- **Voz e autonomia**: Voz, Autonomia.
- **Sistema**: Backup, Ajuda e tutorial (o tutorial Primeiros passos e as páginas da wiki, só leitura), a troca de modo (**Modo sistema** na ilha; **Canvas** no dock) e **Sair do Jarbas**.

O Jarbas tem um ícone na **bandeja do Windows** (Abrir Jarbas, Silenciar/Ativar microfone, Modo canvas/sistema, Sair do Jarbas; duplo clique abre). O **X** do canvas só esconde a janela (o Jarbas continua rodando; opção "Fechar a janela mantém o Jarbas rodando" no rodapé do diálogo Voz, ligada por padrão); Alt+F4 e um `taskkill` comum encerram de forma limpa.

O Menu se alcança por `Tab`; `Enter`/`↓` o abrem no primeiro item, as setas percorrem os itens, `Esc` fecha e devolve o foco ao botão; um clique fora também fecha. Na ilha o Menu sempre cabe na janela (abre para cima quando falta espaço embaixo, ou rola por dentro); no dock ele desce da barra e o dock cresce para mostrá-lo, voltando depois à altura em que você o deixou.

## Atalhos

- `Ctrl+N`: abre "Nova sessão".
- `Ctrl+J`: abre/fecha o painel de conversa com o Jarbas.
- `Esc`: fecha o diálogo ou o painel aberto.
- **Ctrl+Shift+J** (atalho global, só no modo sistema): traz o dock à frente.

Confirmações do Jarbas só valem por clique no botão; nenhum atalho confirma.

## Voz

Diga **“Jarbas”** ou bata **duas palmas**, fale o pedido e ouça a resposta. Tudo roda nesta máquina (whisper.cpp e
Piper), sem nenhuma chave de API e sem enviar áudio para fora.

- Ligue em **Voz** (Menu → Voz e autonomia → Voz, ou clique no ícone do microfone). Na primeira vez, baixe os motores pelos botões
  **Baixar** (nada é baixado sozinho; cada arquivo é conferido pelo SHA-256 fixo).
- O ícone do microfone na ilha mostra: desligado, **vigiando** (nada é transcrito) ou **ouvindo** (transcrevendo). O
  botão ao lado deixa mudo (corta o microfone; avisos e respostas continuam audíveis).
- A legenda mostra a transcrição em duas etapas: cinza (provisória) e branca (final). Depois da resposta falada, o Jarbas
  escuta por mais 8 s para você continuar a conversa.
- Comandos locais: “parar”, “chega”, “silêncio” (para de falar), “cancela” (para o Jarbas), “repete”.
- Por voz o Jarbas confirma pedidos comuns (“confirmo 3”, “recuso 3”), mas **nunca** libera um pedido destrutivo, nunca
  responde proposta de memória e nunca muda a autonomia. Pedido destrutivo só pelo clique no botão do cartão (nem o
  texto digitado “confirmo N destrutivo” existe mais); proposta de memória e autonomia continuam só pelo clique ou pelo texto digitado.
- Na primeira vez (ou em **Voz → Configurar…**) um assistente de 5 passos leva de "nada instalado" a "a palavra
  funciona na minha voz": ① baixar os motores, ② testar o microfone (medidor e duas palmas), ③ gravar 12–24 clipes de
  2 s (3‑2‑1, ouvir, manter/regravar), ④ retreinar o modelo da palavra (`tools/wakeword/run_pipeline.py`, 20–60 min só
  com CPU, limite de 90 min, só nesta máquina; **Preparar ambiente** cria o venv se faltar) e ⑤ testar. Nada acontece sem o seu clique. Enquanto o
  assistente está aberto, a palavra e as palmas não abrem turnos (servem só de conferência).
- A palavra “Jarbas” do repositório foi treinada só com vozes sintéticas: o assistente é o caminho principal para
  ensiná-la a sua voz. Alternativa manual: `tools/wakeword/record.py` + os passos do `tools/wakeword/README.md`.
- Os clipes são a **única** gravação em disco: ficam em `~/jarbas-wakeword-recordings/` (nunca no repositório nem na
  pasta de dados) e **Apagar todas as gravações** os remove (junto com o que o treino derivou deles). O modelo novo só é
  ativado se passar na verificação (`verify.py`) e o SHA-256 dele fica em `voice-settings.json`; **Voltar ao modelo
  padrão** no diálogo Voz volta ao modelo do repositório (o seu fica guardado e pode ser reativado com **Usar o modelo
  da minha voz**). O modelo da palavra é CC BY-NC-SA 4.0 (uso pessoal).

## Rotinas

Uma **rotina** liga um gatilho a uma lista fechada de ações do próprio Jarbas, configurada **só** em **Rotinas** (ação
rápida da ilha ou **Voz → Rotinas…**): nem a voz, nem o texto digitado, nem o cérebro criam ou mudam rotinas.

- Gatilhos: uma frase curta depois da ativação ("bom dia Jarbas"; até 5 palavras, comparada sem acento nem pontuação,
  antes dos comandos locais e do cérebro — por isso frases como "parar" ou "confirmo 3" são recusadas), **três palmas**
  (uma rotina; duas palmas continuam abrindo um turno), um horário diário (tolerância de 10 min; um horário perdido com
  o app fechado não toca depois) e o início do app.
- Ações: falar, resumo do dia (tarefas ativas, pedidos aguardando, sessões abertas, autonomia, até 3 títulos — composto
  pelo app; a saudação segue a hora local: bom dia, boa tarde ou boa noite), abrir sessão do Claude Code num projeto
  registrado, trazer uma tarefa à frente, **baixar** a autonomia (nunca sobe), ligar/desligar a voz ou o mudo, conversa
  nova, mandar um texto ao Jarbas (vale como um pedido falado; uma rotina nunca confirma nem recusa pedidos — um texto que comece com
  "confirmo"/"recuso" é recusado no editor). Uma rotina por vez, 60 s
  no total; a primeira ação que falhar para a rotina.
- Duas amostras desabilitadas vêm prontas ("Bom dia, Jarbas" e "Três palmas"). As rotinas ficam em `routines.json` no
  perfil do app; a auditoria do Jarbas registra só códigos e contagens (`voice_routine`), nunca nomes ou textos.

## Backup

**Backup** (Menu → Sistema) faz, em um clique, uma cópia completa e verificável do que o Jarbas sabe, e restaura
essa cópia nesta ou em outra máquina.

- **Fazer backup agora** pede a pasta (seletor do sistema; sugestão `Documentos/Jarbas Backups`) e cria
  `jarbas-backup-<AAAA-MM-DD-HHMMSS>/` com `data/jarbas.db` (cópia consistente do banco feita pelo Jarbas: sessões,
  tarefas, memória, histórico, auditoria, projetos, regras, autonomia), o modelo da sua voz (`data/voice/wake/`), as
  preferências de voz, as rotinas e o layout (`profile/`), opcionalmente as gravações da palavra (`recordings/`), e um
  `manifest.json` com o SHA-256 e o tamanho de cada arquivo. Cada cópia é conferida relendo o arquivo. Sem zip: a pasta
  é sua; compacte se quiser.
- **Nunca** entram: credenciais (`run/`, tokens de sessão), `sessions/`, os motores de voz (baixáveis de novo), caches.
  Nem a pasta de dados, nem o perfil do app, nem o repositório, nem a pasta das gravações da palavra podem ser destino
  ou origem. Uma pasta que não dá para resolver (pendrive desplugado) aparece como "não foi possível escrever".
- **Restaurar de uma pasta…** confere tudo antes de mexer em qualquer coisa (manifest, hashes, versão do banco — um
  backup de uma versão mais nova do Jarbas é recusado), mostra a data, as contagens (sessões, tarefas, memórias) e
  quantas sessões ativas serão encerradas, e exige que você digite **`restaurar`**. Então o Jarbas para, os dados atuais
  vão para `restore-aside-<ts>/` (na pasta de dados e no perfil), os do backup entram, e o Jarbas volta; qualquer falha
  recoloca os dados anteriores. As cópias "aside" ficam até **Apagar cópias antigas** (sempre dois cliques do mouse: o
  primeiro mostra a confirmação, o segundo apaga). Nada disso roda por voz, rotina ou pelo cérebro.
- **Restauração que não pôde ser desfeita por completo, ou interrompida** (o app fechou, travou ou foi morto no meio):
  o estado mostra `rollback_incomplete` — parte dos seus arquivos atuais pode estar nas pastas `restore-aside-*`. Antes
  de parar o Jarbas o app grava um marcador em `backup.json` (e anota quando a cópia terminou); ao abrir de novo com o
  marcador presente e a cópia **não** terminada, ele desfaz sozinho: os arquivos copiados pela metade vão para
  `restore-partial-<ts>/` (nunca apagados) e as cópias antigas voltam (o banco com `-wal`/`-shm` primeiro, depois o
  resto, nunca por cima de um arquivo que já está lá) **antes** de iniciar o Jarbas. O Jarbas só é iniciado com
  `jarbas.db` no lugar, também depois de reabrir o app; sem ele a conexão fica em erro com "restauração interrompida:
  os seus arquivos estão nas cópias antigas" (ou, sem cópias antigas, pedindo para copiar o `data/jarbas.db` de um
  backup para a pasta de dados) — um banco vazio novo nunca é criado por cima. Devolva o banco e clique em tentar de
  novo.
  Nesse estado apagar as cópias antigas mostra um aviso forte antes do segundo clique.
- **Backup automático diário (mantém os 7 últimos)**: pasta escolhida uma vez; roda na primeira oportunidade de cada
  dia com o Jarbas conectado; só pastas `jarbas-backup-*` dessa pasta entram na retenção.
- A auditoria registra só códigos e contagens (`desktop_backup_created`, `desktop_backup_failed`,
  `desktop_restore_started`, `desktop_restore_done`, `desktop_restore_failed`, `desktop_backup_auto`, `snapshot_db`),
  nunca caminhos. As preferências ficam em `backup.json` no perfil do app.

## Primeiros passos, contas e sessões conhecidas

O **tutorial da primeira vez** ("Primeiros passos": Boas-vindas, Contas, Sessões, Pronto) abre sozinho enquanto
`<perfil>/first-run.json` não existe (`{ "version": 1, "status": "done" | "skipped" }`; arquivo ausente ou inválido =
pendente). O arquivo é do processo principal: o renderer só pede `first_run_set { action: 'complete' | 'skip' }`
(Concluir, ou Pular/Esc enquanto pendente; reaberto depois, fechar não grava nada), main grava, empurra
`first_run_state` e audita `desktop_first_run {action}`. Reabre em Menu → Sistema → Ajuda e tutorial (Primeiros passos). O assistente de voz
**não abre mais sozinho**: o último passo oferece "Configurar a voz agora…" e ele segue em Menu → Voz e autonomia → Voz →
Configurar….

- **Contas**: o daemon só confere `claude`/`codex`/`opencode` (versão e `claude auth status` / `codex login status`;
  o opencode, sem comando de status, aparece como "instalado"); a saída é reduzida a um estado e descartada. "Abrir o
  terminal para conectar" manda só o provedor: o daemon abre uma janela de console do Windows com o comando fixo da
  ferramenta (`claude auth login`, `codex login`, `opencode auth login`); o login é todo fora do Jarbas, que só
  confere de novo (a cada 3 s, até 40 vezes). Nenhum segredo é lido, guardado ou auditado.
- **Sessões**: "Sim, conhecer todas (recomendado)" / "Escolher pastas…" / "Agora não" definem o escopo do índice
  persistente (`off` é o padrão; "Desligar o índice" volta a `off` e apaga o que foi guardado). O índice guarda só
  provedor, id, título da ferramenta, pasta, datas, tamanho e o caminho relativo à pasta pessoal (nunca conteúdo) e é
  atualizado ao iniciar e a cada 5 minutos. Os apelidos (`Renomear…` em Sessões externas) ficam no banco do Jarbas,
  nunca nas pastas das ferramentas; a janela de uma sessão no canvas tem o ✎ para renomear.
- **Testes** (nunca a home nem os perfis reais): `JARBAS_TEST_ACCOUNTS=fake` (só com pasta de dados temporária e
  `JARBAS_TEST_HOME`) troca as sondas por `<home de teste>/.jarbas-fake-accounts.json` e o terminal por um lançador que
  só registra em `<dados>/fake-login.log`. Todo e2e semeia `first-run.json` (`seedVoiceSetupDone` em
  `test/e2e/seed-voice.mjs`; `seedVoiceOnly` e `seedFirstRunDone` separados); `pnpm --filter @jarbas/desktop
  e2e:first-run` percorre o tutorial inteiro, o índice, pular/reabrir e a retomada pelo nome.

## Sessões externas

**Sessões externas** (Menu → Trabalho) lista, só leitura, as sessões que você já tem em outras
ferramentas, e deixa continuar uma delas aqui ou transferir o contexto por um resumo. Nada é automático; o Jarbas não
escreve nada nas pastas das outras ferramentas (nunca segue links; para listar lê no máximo 64 KB do começo de cada
arquivo e, no Claude Code, mais 64 KB do fim; 32 MB para resumir; no máximo 500 por origem; sessões em pastas do
próprio Jarbas — pasta de dados, `brain-work`, `jarbas-e2e-*` — não aparecem). Mas uma sessão **continuada** é o
próprio agente rodando: o `claude --resume` (ou `codex resume`) segue gravando o arquivo de sessão dele lá, como faria
no terminal.

- **Título**: o do próprio Claude Code quando existe (o nome dado com `/rename` > o título gerado pela IA > a linha de
  resumo), lido do fim do arquivo; senão a primeira mensagem. Cada linha mostra a pasta, a **última atividade** e o
  **tamanho do arquivo** (a listagem não lê o arquivo inteiro, então não sabe quantas mensagens ele tem; no claude.ai a
  contagem de mensagens vem exata da exportação).
- **Chave para retomar**: ao escolher uma sessão do Claude Code (ou do Codex) o painel mostra o comando que a retoma no
  terminal, `claude --resume <id>` (o id é o nome do arquivo `.jsonl`), com **Copiar comando**. Uma conversa do
  claude.ai mostra o link `https://claude.ai/chat/<uuid>` (montado do uuid da exportação), com **Abrir no navegador** e
  **Copiar link**. O processo principal monta o texto e o link a partir do id (a página nunca manda texto livre nem
  URL) e só abre `https://claude.ai/chat/<uuid>` de uma conversa da exportação importada.
- **Origem guardada**: a sessão criada por **Continuar no Jarbas** ou por **Abrir sessão com…** guarda de onde veio
  (ferramenta, id — a chave do `--resume` —, título e, no claude.ai, o link) no banco do Jarbas, e isso sobrevive a
  reinícios; **Criar tarefa** põe essa origem como a primeira nota da tarefa
  (`Origem: Claude Code — “…” — retomar: claude --resume <id>`).

| Origem | Listar | Continuar nativamente | Transferir (resumo) |
|---|---|---|---|
| Claude Code (`~/.claude/projects/*/*.jsonl`) | sim | sim (`claude --resume <id>`, com o hook do Jarbas e o nível de autonomia da pasta) | sim |
| Codex (`~/.codex/sessions/**/rollout-*.jsonl`) | sim | só se o CLI `codex` existir e `codex --help` listar `resume`; senão só transferir | sim |
| opencode (`~/.local/share/opencode/storage/session/**`) | sim, se existir | não nesta versão | sim |
| claude.ai (chat) | sim, importando `conversations.json` (exportação de dados) | não (sem API local) | sim |
| Cowork | não | não | não (sem exportação) |

- **Continuar no Jarbas** cria uma sessão do Jarbas na pasta da sessão original (ela precisa existir; uma pasta não
  registrada como projeto fica no nível **Perguntar**) e retoma a conversa pelo próprio agente. O painel mostra a pasta
  inteira antes do botão (o agente começa nela). Uma sessão que já está aberta no Jarbas (importada, ou um worker do
  Jarbas com o mesmo id) aparece como **aberta no Jarbas** e não é continuada de novo (o Jarbas recusa com `busy`)
  até ser fechada. Com o índice ligado o cérebro também **lista** as sessões conhecidas e **retoma** uma pelo nome ou
  id (`retomar_sessao`: o id é resolvido só no daemon, o nível de autonomia da pasta manda — em Perguntar vira o cartão
  "Retomar uma sessão" —, e uma sessão usada nos últimos 2 minutos ou já aberta no Jarbas é recusada). O banner "O
  Jarbas ainda não conhece todas as suas sessões" do diálogo oferece "Conhecer todas (recomendado)"; "ativa agora"
  marca a que pode estar aberta em outro terminal; "Resumir e transferir" continua só pela interface.
- **Resumir e transferir…** pede ao Claude (um `claude -p` separado, **sem ferramentas e sem MCP**, sem gravar sessão em
  `~/.claude`, com a transcrição marcada como dado não confiável) um resumo em PT-BR de até 4.000 caracteres: objetivo,
  estado atual, próximos passos, arquivos citados. Se o seu `claude` não tiver a opção `--no-session-persistence`, o
  resumo fica indisponível (falha fechada). O resumo aparece num campo editável e **nada roda sem o seu clique**:
  **Criar tarefa** cria a tarefa com o resumo como primeiras notas; **Abrir sessão com Claude Code/Codex/Hermes** abre
  uma sessão nova num projeto registrado com o resumo como texto inicial (para o Claude, numa linha só). Uma
  transcrição maliciosa só pode distorcer o resumo que você lê antes de usar. Depois do clique, o resumo usado como
  texto inicial é um prompt de lançamento comum e é auditado como qualquer outro (`send_input` com `via: 'launch'`).
- **Importar exportação do claude.ai…** abre o seletor de arquivos para o `conversations.json` da exportação de dados
  (≤ 64 MB, formato conferido inteiro: ou tudo entra, ou nada). O arquivo é só lido; as conversas ficam na memória do
  Jarbas até ele reiniciar (o app registra de novo ao reconectar).
- A auditoria das ações de sessões externas registra só códigos e contagens (`session_imported {provider}`,
  `handoff_summary {provider, chars}`, `chat_export_registered {conversations, replace}`, `external_refused {code}`),
  nunca títulos, pastas ou texto.

## Canvas

- Pan: arraste o fundo (ou segure Espaço e arraste).
- Zoom: Ctrl + roda do mouse (0,4× a 2×, centrado no cursor). Roda simples sobre o fundo faz pan.
- Janelas: arraste pela barra, redimensione pelo canto. Bolinha vermelha para a sessão (pede confirmação), amarela minimiza (vira ícone na ilha), verde maximiza.

## Modo sistema

O Jarbas tem dois modos de uso, alternáveis a qualquer momento sem reiniciar (ilha → Menu → **Modo sistema**; dock → Menu → **Canvas**; ou os botões "Modo de uso" no rodapé do diálogo Voz). A escolha fica em `<perfil>/appearance.json` (`{ "mode": "canvas" | "system" }`; o antigo `{ "translucent" }` é lido como canvas e a opção "fundo translúcido" não existe mais) e é auditada como `desktop_appearance_mode {mode}` (com o Jarbas desconectado, a auditoria espera a reconexão). Uma troca pedida enquanto outra está em curso espera a primeira terminar; a troca é recusada durante o retreino da palavra.

- **Modo canvas** (padrão): a janela única com o canvas, a ilha e o dock de conversa, como sempre.
- **Modo sistema**: uma camada sobre o Windows.
  - **Dock**: barra fina no topo do monitor (sempre à frente — inclusive da barra de tarefas e da aura —, fora da barra de tarefas, arrastável pela alça; largura por conteúdo) com as contagens, a autonomia, o microfone, **Nova sessão** e o **Menu** da ilha (que desce da barra); os pedidos de confirmação do Jarbas, as propostas de memória e os avisos do Claude descem dela como cards. Quando o app desiste de conectar ao Jarbas (conexão em erro), **Tentar novamente** no dock tenta de novo, como na ilha. Fechar o dock (Alt+F4) fecha o Jarbas.
  - **Aura**: uma borda suave em cada monitor (o monitor inteiro, incluindo a faixa da barra de tarefas) que mostra só o estado da voz — escondida com a voz desligada/muda, tênue vigiando, pulsando ouvindo, azul pensando, violeta falando, vermelha por um instante num erro, um lampejo no despertar. Nunca cobre cliques, nunca recebe foco, nunca mostra texto, nunca recebe nada além do estado da voz.
  - **Janelas de sessão**: uma janela nativa por sessão (título da sessão, ícone do Jarbas) com o terminal e uma faixa mínima (status, autonomia, Parar). O Jarbas as dispõe no monitor do dock (1 → centro; 2 → metades; 3–4 → grade 2×2; 5+ → 3 colunas) e cuida do foco: um pedido de confirmação traz a janela à frente (restaurando-a se estiver minimizada) e pisca na barra de tarefas; uma sessão chamada por voz (o título dela, como palavra inteira, na frase) vem à frente; uma sessão sem saída há 10 minutos é minimizada. Fechar a janela pergunta **"Parar a sessão ou só fechar a janela?"** — só fechar mantém a sessão rodando (a janela volta num pedido de confirmação ou numa chamada por voz); depois de **Cancelar**, a pergunta daquela janela fica 10 s sem reabrir. Uma janela de sessão só vê e só pede o que é da própria sessão.
  - **Diálogos**: os mesmos diálogos abrem numa janela própria, modal ao dock (por isso, enquanto um diálogo está aberto, o Windows o mantém à frente dos outros programas e o dock não recebe cliques; Esc fecha).
  - Multi-monitor: arraste o dock para outro monitor e as janelas de sessão vão com ele; a aura cobre todos. Ao desconectar um monitor, o dock e as janelas voltam ao principal.
- Falhas: se o modo sistema não conseguir abrir, ou se o dock cair repetidamente, o Jarbas volta sozinho ao modo canvas (uma abertura que falhou salva o canvas). Uma janela de sessão que cai é recarregada (até 5 vezes por minuto; depois mostra uma página de erro); a aura que cai fica fechada até a próxima troca de modo ou mudança de monitor.
- As confirmações nativas (autonomia "Autônomo total", "Parar a sessão ou só fechar a janela?" e as demais caixas do sistema) abrem uma de cada vez.
- Segurança: cada janela só manda ao processo principal as mensagens do seu tipo (o dock não salva layout nem faz backup; uma janela de sessão só pede/recebe o que é da sua sessão; a aura não tem canal de envio); as respostas voltam só para a janela que pediu; `alwaysOnTop` só no dock e na aura; o atalho global só existe no modo sistema.

O ícone do app (gato malhado em fundo verde-água) é `resources/icon/jarbas.svg`; `jarbas.png` e `jarbas.ico` saem dele com `pnpm --filter @jarbas/desktop exec electron ../../tools/icon/render.cjs`.

## Pareamento

Se o Jarbas já estiver rodando fora do app (por exemplo, um console aberto antes), o app pede o pareamento. Um código de 6 dígitos aparece apenas na notificação do sistema (Windows/macOS). Digite-o no diálogo "Parear com o Jarbas". O código expira em 2 minutos. Um novo código só pode ser pedido 30 s depois do anterior, e no máximo 10 por hora. Cada 5 tentativas erradas bloqueiam o pareamento por um tempo que dobra a cada vez (5, 10 e 20 minutos); o 4º bloqueio desativa o pareamento até o Jarbas ser reiniciado.

Todo pareamento bem-sucedido gera um aviso (notificação do sistema, ilha do app e console): "Um cliente foi pareado com o Jarbas agora. Se não foi você, feche o Jarbas e reinicie."

Se a notificação não aparecer:

- Windows: verifique o Assistente de Foco. Em modo desenvolvimento, as notificações podem não aparecer sem um atalho do app no Menu Iniciar (AppUserModelID/AUMID); o instalador vai resolver isso.
- macOS: as notificações saem pelo Script Editor (`osascript`); permita notificações do "Script Editor" em Ajustes do Sistema → Notificações.

## Testes

- `pnpm check` (typecheck + testes unitários), na raiz.
- `pnpm --filter @jarbas/desktop e2e:all` roda os testes de ponta a ponta (canvas, ilha, diálogos, fumaça, queda do daemon, dock, memória, tarefas, autonomia, áudio, voz, assistente de voz, primeiros passos, rotinas, backup, sessões externas e modo sistema; a voz com motores
falsos e áudio sintético injetado) com Playwright + Electron. Precisam de tela; não fazem parte do `pnpm test`. Usam sempre uma pasta de dados temporária. Todos usam o cérebro roteirizado; só `JARBAS_E2E_REAL_BRAIN=1` faz o `e2e:dock` mandar uma mensagem ao cérebro real.

## Limitações conhecidas

- Execução apenas em modo desenvolvimento (node + tsx); ainda não há instalador.
- Voz: verificada só com motores falsos e áudio injetado; o uso com os motores reais e o microfone ainda é conferido
  à mão. No macOS o whisper ainda não tem binário.
- Modo sistema: pensado e verificado só no Windows, sem acrílico/mica; verificado com um monitor só (multi-monitor só nos testes unitários).
  O uso com dois monitores, o atalho global real e o desligamento do Windows ainda são conferidos à mão.
