---
id: ativacao
titulo: Ativação por palavra e por palmas
resumo: Como acordar o Jarbas: dizer "Jarbas" ou bater duas palmas. Sensibilidades, modelo da palavra treinado com a sua voz e o que fazer quando dispara sem querer.
apelidos:
  - palavra de ativação
  - palavra de ativação jarbas
  - duas palmas
  - bater palmas
  - acordar o jarbas
  - chamar o jarbas
  - sensibilidade
  - o jarbas dispara sozinho
  - o jarbas não acorda
  - treinar a minha voz
  - ei jarbas
onde: Menu → Voz e autonomia → Voz (aba Chamar; assistente em Configurar…, aba Geral)
quem: [interface, voz]
cobre:
  - dialogo:voice
  - dialogo:voice_setup
---

## O que é

Para falar com o Jarbas por voz é preciso acordá-lo. Há dois jeitos, que podem ser ligados ou desligados separadamente: a palavra "Jarbas" e duas palmas. Ao ativar, o Jarbas toca um som curto, o reator passa a "ouvindo" e a janela principal vem à frente; só o que você diz depois disso é transcrito. Enquanto está dormindo ("aguardando “Jarbas” ou duas palmas") o microfone só vigia energia e a palavra, sem transcrever nada.

Enquanto o Jarbas fala, duas palmas ou a palavra interrompem a fala e abrem a escuta. Para ele não se acordar com a própria voz, nesse momento a palavra e as palmas só valem se vierem bem acima do som da saída.

Três palmas não acordam o Jarbas: só funcionam como gatilho de uma rotina (página rotinas), e só se houver uma rotina habilitada com esse gatilho. O uso mais comum é o **Modo Jarvis**: três palmas e o Jarbas toca "Back in Black", te cumprimenta pelo nome, abre os sites e lê as notícias do dia. As palmas só funcionam com a voz ligada.

## Como usar por voz

Diga "Jarbas" (ou bata duas palmas, com um intervalo curto entre elas) e depois fale o pedido. Se uma palavra ou palma disparar sem você querer, o Jarbas só abre uma escuta curta e encerra sozinho se não ouvir voz.

## Como usar pela interface

Menu → Voz e autonomia → Voz, aba **Chamar**:

- "Palavra “Jarbas”" liga ou desliga a palavra (precisa do modelo da palavra instalado) e "Duas palmas" liga ou desliga as palmas.
- Em **Avançado**: "Sensibilidade da palavra" (0,50 é o padrão e mais rigoroso; mais sensível ouve melhor, mas pode disparar sozinho) e "Sensibilidade das palmas".
- Também em Avançado, "Modelo da palavra": padrão (vozes sintéticas) ou treinado com a sua voz. Para treinar com a sua voz use "Configurar…" na aba Geral (passos Gravar a sua voz (opcional) e Retreinar a palavra; gravar não é obrigatório para usar a palavra): o assistente pede clipes de "Jarbas" e de "ei Jarbas", pelo menos 12 antes de retreinar, e o retreino leva de 20 a 60 minutos só na CPU. O modelo novo só é ativado se passar na verificação.

## Limites e segurança

Se o microfone estiver mudo ou a voz desligada, nada acorda o Jarbas. Ativar por palavra ou palmas só abre a escuta: não libera nada. Os clipes de treino ficam só em ~/jarbas-wakeword-recordings, nunca saem da máquina e podem ser apagados no assistente. O modelo padrão foi treinado só com vozes sintéticas, então pode errar mais do que um modelo treinado com a sua voz.

### Fala de fundo (TV, vídeo, outras pessoas)

A palavra passa por duas etapas: o modelo da palavra marca o trecho de fala e o Whisper confere se a frase começa com "Jarbas" (ou "ei Jarbas", "oi Jarbas"…). Para a fala de fundo não virar comando:

- Se o modelo deu nota alta (15% ou mais), a conferência sempre acontece. Se a nota foi baixa, a conferência só acontece para uma fala curta (até 3 segundos, o tamanho de "Jarbas" ou "ei Jarbas"), e ela só vale se o Whisper escrever "Jarbas" exatamente, no começo (variações como "Jarvas" ou "Jares" só são aceitas com nota alta). Uma ativação de nota baixa nunca executa o pedido na mesma respiração: abre a escuta normal.
- Depois de 5 conferências recusadas seguidas, o Jarbas pausa as conferências de nota baixa por 10 segundos; se a fala de fundo continua, a pausa dobra (20, 40, no máximo 60 segundos) e volta ao normal depois de 2 minutos sem recusas ou ao primeiro "Jarbas" aceito. Notas altas e duas palmas não são afetadas pela pausa.
- Pedido na mesma respiração só até 12 palavras e 6 segundos; mais que isso abre a escuta normal.

Os números vêm do uso real de 27/11: das 8.047 conferências recusadas, 77% tinham nota 0% ou 1%, mas 47 das 155 ativações aceitas também tinham nota até 1% (o modelo padrão foi treinado com vozes sintéticas). Por isso a nota baixa não bloqueia, só restringe. Treinar o modelo com a sua voz ("Configurar…") sobe as notas e reduz as restrições.

## Perguntas frequentes

**Ele acorda sem eu chamar.** Diminua a "Sensibilidade da palavra" ou das palmas, ou desligue uma das ativações.

**Ele não acorda quando chamo.** Aumente a sensibilidade, confira o microfone na aba Geral, veja se não está em "Mudo" (aba Geral) e treine o modelo com a sua voz em "Configurar…".

**Posso mudar a palavra "Jarbas"?** Não: a palavra de ativação é "Jarbas".

**Como uso três palmas?** Crie uma rotina com o gatilho "três palmas" em Menu → Capacidades → Rotinas.
