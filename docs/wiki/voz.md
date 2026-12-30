---
id: voz
titulo: Voz
resumo: Falar com o Jarbas e ouvir as respostas, tudo local. Motores de voz, microfone, reconhecimento rápido ou preciso, modelo do Whisper, mudo e o assistente Configurar.
apelidos:
  - falar com o jarbas
  - ligar a voz
  - desligar a voz
  - microfone
  - mudo
  - silenciar o microfone
  - motores de voz
  - baixar os motores
  - modelo do whisper
  - reconhecimento rápido
  - tinyasr
  - voz do jarbas
  - o jarbas não me ouve
  - configurar a voz
onde: Menu → Voz e autonomia → Voz
quem: [interface, voz]
cobre:
  - dialogo:voice
  - dialogo:voice_setup
  - tela:Indicador de microfone
---

## O que é

A voz do Jarbas escuta o microfone, transcreve o que você diz com o Whisper (ou, se você escolher, com o TinyASR, mais rápido) e fala as respostas com o Piper (ou, se você baixar, com o Kokoro, uma voz mais natural). Tudo roda nesta máquina: o áudio fica só em memória, nada sai daqui e nada é gravado em disco (a única exceção são os clipes que você mesmo grava em "Configurar…").

O indicador de microfone na ilha (ou no dock do modo sistema) mostra: desligado, vigiando (nada é transcrito), ouvindo (transcrevendo) e gravando (só durante o assistente de configuração). Ao lado há o botão para silenciar ou ativar o microfone.

## Como usar por voz

- Ative com a palavra "Jarbas" ou com duas palmas (página ativacao) e fale o pedido. A frase termina sozinha depois de um breve silêncio, com no máximo 20 segundos por frase. Sem voz nenhuma por cerca de 8 segundos, a escuta encerra.
- Primeiro aparece a legenda provisória, depois o texto final é enviado ao cérebro. Se a transcrição final vier vazia (ou falhar) mas a legenda provisória tinha pelo menos duas palavras, o Jarbas usa a última legenda como pedido; se não tinha, ele diz "não entendi, repete?" e nunca descarta o pedido em silêncio; a resposta é falada (cortada em 600 caracteres; o resto fica só na legenda).
- Pedido na mesma respiração ("Jarbas, que horas são?" sem pausa): vale só até 12 palavras e 6 segundos. Fala mais longa depois de "Jarbas" (uma frase de vídeo, de TV ou de outras pessoas) não vira comando: o Jarbas abre uma escuta normal e você precisa fazer a pausa e pedir.
- Comandos locais, atendidos pelo app sem passar pelo cérebro, aceitos sozinhos ou depois de "Jarbas" ou "ei Jarbas": "parar", "para", "pare", "stop", "chega" ou "silêncio" interrompem a fala; "cancela", "cancelar", "esquece", "para tudo" ou "pode parar" interrompem a fala e param o cérebro; "repete" fala a última resposta de novo. Só valem quando a frase inteira é o comando: "Jarbas, para" para, mas "para o servidor" é conversa e vai ao cérebro. Com o Jarbas falando, "Jarbas, para" dito mais alto que a voz dele também o interrompe.
- Música e volume ("pausa a música", "próxima", "aumenta o volume", "abre o Spotify e procura…") têm página própria: midia.
- "confirmo N" e "recuso N" respondem a pedidos comuns (página confirmacoes). Pela voz nunca se muda a autonomia.
- Quando uma sessão pede uma permissão que sobra para você, o Jarbas avisa qual sessão pediu o quê e você responde "sim" ou "não" na escuta seguinte (página permissoes). Destrutivo só pela voz se você ligar a chave em Autonomia.
- Não existe comando de voz para ligar ou desligar a própria voz; isso é no diálogo (ou numa rotina).

## Como usar pela interface

Menu → Voz e autonomia → Voz abre o diálogo "Voz", com abas. No alto, acima das abas, ficam o estado ("Estado: ... · microfone ...", cinza quando a voz está desligada e verde quando está ligada) e os erros. Sem os motores aparece "voz indisponível: baixe os motores", com o botão **Baixar os motores** ao lado (e a etiqueta "baixe os motores" no item Voz do Menu).

- **Geral**: "Voz ligada", "Mudo (corta o microfone)", "Microfone" e "Saída de áudio" (padrão do sistema ou um dispositivo da lista), "Reconhecimento de fala" (**Rápido (TinyASR)** ou **Preciso (Whisper)**, explicado abaixo), uma linha "Motores: prontos" ou "Faltam motores" e o botão "Configurar…". Ao ligar, aparece o aviso de privacidade. Em **Avançado** (abre sozinho durante um download ou um erro): "Modelo do Whisper" (base, small que é o padrão, medium que é mais preciso e mais lento), a tabela **Motores de voz** (nome, tamanho e estado de cada item, com "Baixar (tamanho)" nos que faltam) e "Reiniciar motores". Nada é baixado sem o seu clique; só vêm de servidores fixos e cada arquivo é conferido por SHA-256 antes do uso.
- **Chamar**: "Palavra “Jarbas”", "Duas palmas" e o botão "Rotinas…". Em **Avançado**: "Sensibilidade da palavra" e "Sensibilidade das palmas" (menos sensível → mais sensível) e o modelo da palavra, com "Usar o modelo da minha voz" ou "Voltar ao modelo padrão" se existir um treinado com a sua voz.
- **Som**: quatro estilos prontos ("Jarvis", grave e levemente metálica; "Mordomo britânico"; "Grave leve"; "Original"), o botão "Ouvir" (fala uma frase de teste com o ajuste atual; precisa da voz ligada) e "Falar respostas do teclado". "Jarvis" e "Mordomo britânico" usam o Kokoro: se ele ainda não foi baixado, aparece "Baixar a voz natural" com o tamanho. Em **Ajustar voz**: "Velocidade" (de 0,7× a 1,3×), "Tom" (de -6, mais grave, a +6, mais aguda) e "Efeito robótico" (de 0% a 100%). Em **Avançado**: "Motor de fala" (Piper, que é o padrão, ou Kokoro) e "Voz do Jarbas" (do Piper: faber, que é o padrão, ou edresson); com o Kokoro escolhido aparece "Voz do Kokoro" (Jarbas, Jarbas grave, Jarbas britânico, alex, santa ou dora) e a voz do Piper vira a reserva.
- **Câmera**: ligar a câmera e deixar o Jarbas olhar (página visao).
- **Tela e app**: "Modo de uso", "Fechar a janela mantém o Jarbas rodando" e "Efeitos 3D" (página modos); o motor experimental fica em Avançado.

- **Kokoro** (opcional): voz natural em português do Brasil, modelo Kokoro-82M. São 6 itens "Kokoro: ..." na tabela de motores, uns 370 MB no total, baixados só no seu clique como os outros. Roda na CPU (a placa de vídeo fica para o Whisper), carrega o modelo em uns 3 a 5 segundos quando a voz liga e costuma levar de 1 a 5 segundos para começar cada frase, conforme o computador. A voz "Jarbas (voz própria, mistura)" é uma mistura 60% alex e 40% santa feita pelo próprio app a partir dos arquivos conferidos; "Jarbas grave" mistura alex com onyx e "Jarbas britânico" mistura alex com lewis, metade de cada. São misturas de vozes de estoque do Kokoro; nenhuma imita uma pessoa. Se o Kokoro faltar, não conferir ou parar de funcionar, o Piper fala no lugar (o diálogo mostra "o Kokoro falhou") e "Reiniciar motores" (aba Geral, em Avançado) tenta o Kokoro de novo.
- O assistente de voz não abre mais sozinho: o tutorial Primeiros passos tem o passo Voz (teste do microfone e estilo da voz, com o botão "Ouvir"; gravar a própria voz é opcional), e "Configurar…" abre o assistente a qualquer hora (5 passos: Motores, Microfone, Gravar a sua voz (opcional), Retreinar a palavra, Testar). Com o Jarbas ouvindo você pode dizer, por exemplo, "continua a sessão Landing page" (página sessoes-externas).

O assistente "Configurar a voz" (os passos 3 e 4 são avançados e opcionais) oferece pacotes de motores com um clique, teste do microfone, gravação de clipes (opcional: "Pular gravação" leva direto ao teste; o mínimo de 12 clipes só vale para retreinar), retreino da palavra com a sua voz (leva de 20 a 60 minutos, só CPU; o modelo novo só vale se passar na verificação) e um teste final. Os clipes ficam em ~/jarbas-wakeword-recordings e podem ser apagados ali.

**Rápido ou preciso** (aba Geral, "Reconhecimento de fala"). O padrão é o **Preciso**; quem já usava a voz continua nele.

- **Rápido (TinyASR)**: usa só o processador. São uns 37 MB para baixar ("Baixar o Rápido"), uns 300 MB de memória e resposta em 0,1 a 0,3 s num comando curto. Com ele escolhido o Whisper não fica carregado na placa de vídeo. Se o Whisper também estiver instalado, ele é usado uma vez quando o Rápido não entende nada de uma fala.
- **Preciso (Whisper)**: o whisper.cpp. Com o modelo medium numa placa NVIDIA, cerca de 0,4 s e 2 GB de memória de vídeo.

O que esperar do Rápido (medido em 30/12/2026, em vozes sintéticas e leitura gravada, não no seu microfone): em comandos erra quase o mesmo que o medium; em fala longa e com ruído erra mais; às vezes devolve nada; escreve errado nomes e palavras em inglês (o app corrige os nomes conhecidos, como Claude Code, Codex e pull request); e ao conferir a palavra "Jarbas" deixa passar de 1 a 5 em cada 100 (o medium, menos de 1 em 100), sem acordar à toa em nenhum dos testes. Quando há um pedido esperando resposta e uma resposta curta não é entendida, ele ouve o mesmo áudio mais uma vez; ainda assim respostas curtas falham bastante, então confira o cartão na tela.

## Limites e segurança

O Kokoro usa o sherpa-onnx v1.13.8, que traz o espeak-ng (GPL) por dentro; por isso ele é baixado só no seu clique e não vai no instalador (veja a pesquisa de 27/11/2026 antes de distribuir o app publicamente).

A voz fica restrita: não muda autonomia, não registra projeto nem regra, não faz pareamento e não responde propostas de memória. Pedidos destrutivos exigem o clique no botão do cartão (nem voz nem texto digitado); a única exceção é a permissão de uma sessão quando você liga "Aceitar minha voz também em pedido destrutivo" (página permissoes). Pode haver "transcrição em CPU" quando a placa de vídeo não é usada, o que é mais lento. A transcrição só funciona se os motores estiverem baixados e conferidos. O macOS ainda não foi validado e lá o motor de transcrição aparece como indisponível.

## Perguntas frequentes

**O Jarbas não me ouve.** Veja o estado em Menu → Voz e autonomia → Voz: se estiver "Mudo", desmarque; confira o microfone escolhido e se os motores estão "pronto". Mensagens possíveis: "microfone negado", "dispositivo de áudio removido", "o áudio do microfone parou" (use "Reiniciar motores").

**Tem como mudar a voz do Jarbas?** Sim: em Menu → Voz e autonomia → Voz, na aba **Som**, escolha um estilo pronto ou abra "Ajustar voz" para mudar velocidade, tom e efeito robótico. Para ela ficar mais grave, leve "Tom" para a esquerda. O botão "Ouvir" toca uma frase de teste. A voz de base se troca em "Motor de fala", "Voz do Kokoro" e "Voz do Jarbas".

**O Kokoro pesa?** Cerca de 370 MB em disco e uns 550 MB de memória enquanto a voz está ligada e o Kokoro escolhido. Os dados de pronúncia (espeak-ng, licença GPL) são baixados à parte e nunca vão embutidos no instalador.

**Por que o Jarbas ignorou o meu "Jarbas" dito de longe ou baixo?** A palavra passa por duas etapas (modelo da palavra e conferência pelo reconhecimento escolhido, Whisper ou TinyASR). Se o modelo mal ouviu a palavra (nota baixa), a conferência só é feita para falas curtas (até 3 segundos) e só aceita "Jarbas" escrito exatamente assim, no começo; se houver muita fala de fundo seguida, o Jarbas pausa essas conferências por 10 a 60 segundos para não gastar processador e placa de vídeo. Bater duas palmas sempre funciona.

**Funciona sem internet?** A voz sim, depois de baixados os motores. O cérebro precisa do Claude Code logado.

**Dá para falar em outro idioma?** Hoje o reconhecimento é usado em português do Brasil; outros idiomas estão só nas ideias futuras.
