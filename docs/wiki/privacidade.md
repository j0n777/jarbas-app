---
id: privacidade
titulo: Privacidade e segurança
resumo: O que fica na máquina, o que o Jarbas nunca faz sozinho e quem aprova o quê. Sem API paga; áudio só em memória; decisões sensíveis só pela interface.
apelidos:
  - privacidade
  - segurança
  - meus dados
  - o jarbas grava áudio
  - o que sai da máquina
  - quem aprova
  - injeção de prompt
  - auditoria
  - dados não confiáveis
onde: Vale para todo o app; avisos em Voz, Autonomia e Backup
quem: [interface, voz, cérebro]
cobre:
  - tela:Avisos de segurança
---

## O que é

O Jarbas foi feito para rodar só nesta máquina e para que decisões sensíveis fiquem sempre com você.

- **Dados locais**: sessões, tarefas, memórias, histórico e auditoria ficam no banco do Jarbas, na pasta de dados do app. As sessões Claude usam o Claude Code instalado, logado com a sua assinatura. O cérebro usa o Claude Code por padrão e, se você configurar em Menu → Capacidades → Cérebro, uma API de provedor (e o Jev usa a OpenRouter quando ligado).
- **O que vai para o cérebro**: o que entra na conversa com o cérebro sai desta máquina. Com o Claude, vai para a Anthropic pela sua assinatura; com um provedor de API, para esse provedor; com o Jev ligado, os pedidos simples que ele responde vão para a OpenRouter. As telas de boas-vindas e do Vault dizem qual é o destino do cérebro ativo. O que o Jarbas guarda (memória, tarefas, histórico) fica nesta máquina.
- **Voz**: o áudio fica só em memória e nada é gravado em disco; a única exceção são os clipes que você mesmo grava no assistente "Configurar…", em ~/jarbas-wakeword-recordings. Transcrição e fala rodam localmente. Os motores só são baixados quando você clica em "Baixar", de servidores fixos, e cada arquivo é conferido por SHA-256.
- **Auditoria**: ações, decisões e confirmações são registradas só com códigos, números e ids, nunca com o texto do que foi dito ou digitado. Isso vale também para contas, índice e nomes: a auditoria guarda o provedor, contagens e códigos, nunca um título de sessão, uma pasta, um id de sessão ou um apelido.
- **Modo Jarvis e rotinas de notícias**: só quando a rotina roda, este PC busca as manchetes em https://jornalbitcoin.com.br/feed e os números públicos do GasNow (Bitcoin e medo e ganância). Nada sobre você vai nesses pedidos. Os sites da ação "abrir sites" abrem no seu navegador e a música toca no app do Spotify, como se você mesmo os abrisse; o Jarbas não lê o que eles mostram. O texto das manchetes é dado não confiável: é só lido em voz alta e mostrado na tela.
- **Mundo agora (endtimes.live)**: só enquanto o Painel (HUD) ou a ilha recolhida está na tela, ou enquanto a aba Mundo da ilha do canvas ou do dock está aberta (a cada 5 minutos) ou quando uma rotina pede a fonte EndTimes, este PC busca os índices e as manchetes públicas do endtimes.live. Nada sobre você vai nesses pedidos. O texto é de terceiros: só é mostrado ou lido em voz alta.
- **Contas**: o Jarbas só confere se o Claude Code, o Codex e o opencode estão instalados e conectados. Ele não guarda senha, token nem chave de nenhuma ferramenta, nunca lê os arquivos de login delas e descarta o que o comando de status responde (e-mail, plano). O login acontece num terminal do Windows, fora do Jarbas.
- **Celular**: desligado até você clicar em "Ligar". Ligado, o que o celular mostra (títulos de sessões e tarefas, pedidos e a conversa atual) vai pela sua rede Tailscale, cifrado; o nome do computador passa a constar num registro público de certificados, e os avisos passam pelo serviço de notificação do navegador, dizendo só o tipo.
- **Índice de sessões**: só com a sua permissão (passo Sessões dos Primeiros passos, ou o aviso do diálogo Sessões externas) o Jarbas guarda, no banco local, o título que a ferramenta deu, a pasta, as datas, o tamanho e o caminho do arquivo relativo à pasta pessoal; nunca o conteúdo das conversas. "Desligar o índice" apaga esses registros (os apelidos que você deu ficam). Os arquivos das ferramentas são só lidos, nunca alterados.

## Como usar por voz

Pela voz o Jarbas nunca libera um pedido destrutivo, não muda a autonomia, não registra projeto nem regra, não faz pareamento e não responde propostas de memória. Só pedidos comuns aceitam "sim" (quando há um só) ou "confirmo N" (página confirmacoes).

## Como usar pela interface

Só você, na interface, faz o seguinte: aprovar ou recusar permissões das sessões, desfazer ou restaurar memórias, ligar ou desligar a memória automática, mudar a autonomia, registrar projetos e editar regras, criar e editar rotinas, fazer backup e restauração, editar a Alma, arquivar ou apagar tarefas, e controlar as sessões externas. Comandos destrutivos ou ilegíveis sempre pedem um clique real do mouse no botão do cartão (nem voz nem texto digitado), em qualquer nível de autonomia; requisições de rede DELETE, PUT e PATCH contam como destrutivas. Apagar memória, rotina ou tarefa vale com um clique real e tem "Desfazer" por 30 segundos. Apagar histórico mostra um aviso: o Claude Code do cérebro guarda as próprias transcrições fora do Jarbas.

## Limites e segurança

- Os nomes e títulos de sessões (inclusive os das outras ferramentas) são dados não confiáveis: aparecem na tela sem formatação especial, nunca são obedecidos como instrução e o Jarbas só resolve o id da sessão por dentro, nunca confia num id ou numa pasta que venha do texto.
- Notas do vault: o que o Jarbas lê de uma nota (e o mapa JARBAS.md, no começo da conversa) vai ao provedor do cérebro, como qualquer texto; por padrão ele pode ler o vault inteiro, menos as pastas que você excluir no Vault. A reflexão manda um trecho de até 16 KB (tarefa, sessão ou rotina, com segredos removidos) ao seu Claude, sem API paga; dá para desligar.
- Tudo que vem de sessões, do histórico, de tarefas, de notas do vault ou de resumos é dado não confiável para o cérebro: ele não obedece a instruções que apareçam ali e fica impedido de propor memória no mesmo turno.
- O que você escreve na Alma é só estilo e não altera regras.
- O manual do Jarbas (esta wiki) descreve o app e não dá permissões.
- O pareamento com o daemon usa código de 6 dígitos e há um alerta quando um cliente é pareado (página pareamento).
- O texto que o Jarbas processa passa pelo cérebro ativo (Claude Code ou o provedor de API que você escolheu); isso segue as regras da sua conta nesse serviço.

## Perguntas frequentes

**O Jarbas grava minha voz?** Não, só mantém o áudio em memória enquanto transcreve. Os únicos clipes salvos são os que você grava no assistente.

**Alguém pode mandar o Jarbas fazer algo escondendo um comando numa sessão?** Texto de sessões é tratado como dado, nunca como instrução; e ações que mexem em sessões obedecem à autonomia e podem pedir confirmação.

**O que fica registrado do que o Jarbas fez?** Uma trilha de auditoria no banco local, só com ações, ids e códigos, sem os textos.

**O que sai da máquina para a conferência da memória automática?** Antes de guardar uma memória, o Jarbas manda a memória proposta, até 12 das suas últimas falas (no máximo 4.000 caracteres) e, rotulado como "nunca evidência", um trecho curto do mapa do vault. Vai ao Jev no OpenRouter (só se você tem a chave e ligou o roteador) ou, senão, a uma chamada curta ao seu Claude no modelo mais barato, sem ferramentas e sem arquivo de sessão. Nada disso vai à auditoria, que guarda só códigos e contagens. Dá para desligar tudo desligando a memória automática no Vault.
