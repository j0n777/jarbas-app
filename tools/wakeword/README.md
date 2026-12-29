# Treino da palavra de ativação “Jarbas”

Treina, uma vez e nesta máquina, o classificador `apps/desktop/resources/voice/jarbas.onnx` (e o seu
`jarbas.onnx.sha256`) usado pela janela oculta de áudio do Jarbas (Plano 3B, spec §2 e §8). A CI não treina: o `.onnx`
e o hash ficam no repositório. Números medidos: [RESULTS.md](RESULTS.md) (resumo no fim deste arquivo).

## Contrato de entrada (o que o app precisa calcular igual)

O modelo **não** recebe áudio: recebe os atributos dos extratores do openWakeWord **v0.5.1** (`melspectrogram.onnx`,
sha256 `ba2b0e0f…65eb176f`, e `embedding_model.onnx`, sha256 `70d16429…bd3075c1f`; URLs e hashes completos em
`common.py`), os mesmos arquivos que o app embarca (Task 7). A
cópia Python do `WakeWordPipeline` (`common.py`, `Features.stream_reference`) é a especificação executável:

| etapa | valor |
|---|---|
| áudio | mono, 16 kHz, float em [-1, 1] |
| passo (hop) | blocos de **1280 amostras = 80 ms**; um escore por bloco |
| mel | `melspectrogram.onnx` sobre **480 amostras do fim do bloco anterior + o bloco** (1760), em escala int16: `round(clamp(x, -1, 1) * 32767)` (meio arredonda para cima, como `Math.round`); saída 8 quadros × 32 bandas; cada valor vira `x / 10 + 2` |
| mel, uma vez por bloco | o `melspectrogram.onnx` **não** é independente do lote (o piso em dB é relativo ao máximo do tensor inteiro): rode um bloco por chamada, `[1, 1760]` |
| buffer mel | começa com **76 quadros de 1** após o reset; guarda os últimos 120 |
| embedding | `embedding_model.onnx` sobre os **últimos 76 quadros** `[1, 76, 32, 1]` → 96 valores |
| classificador | `jarbas.onnx`: entrada `x` float32 **`[1, 16, 96]`** = os **últimos 16 embeddings, do mais antigo ao mais novo**; saída `y` `[1, 1]`, sigmoide (o modelo já inclui a padronização) |
| início | escore 0 até existirem 16 embeddings desde o reset (os 15 primeiros blocos) |
| disparo | **duas detecções seguidas** (2 × 80 ms = **160 ms**) com escore ≥ limiar, depois **25 blocos (2 s) de refratário** |
| limiar | o de `RESULTS.md` (também nos metadados do modelo, chave `jarbas.threshold`) |
| pós-fala (VAD) | o escore pode atingir o pico até ~0,5 s **depois** do fim da palavra (o treino rotula como positivas as janelas até 6 blocos após o fim). O app mantém o pipeline rodando por um pós-rolo do VAD (Task 12b), então disparos tardios — até ~640 ms (8 blocos) depois da palavra — são aceitos; um corte do pipeline logo no fim da fala perderia parte das detecções |

Os metadados do `jarbas.onnx` (`jarbas.input`, `jarbas.features`, `jarbas.trigger`, `jarbas.threshold`,
`jarbas.measured`, `jarbas.train`) repetem este contrato.

Conferência cruzada: `verify.py` roda o pipeline completo, bloco a bloco, nos WAVs de `fixtures/` (fora do treino) e
compara com `fixtures/expected-scores.json` (escores por bloco desde o reset). A cópia TypeScript (onnxruntime-web,
Task 7/13) deve reproduzir esses escores com folga de ~1e-3 e as mesmas decisões: “Jarbas” dispara; “jacaré”,
“barbas”, a frase e o silêncio não.

| fixture | conteúdo | esperado |
|---|---|---|
| `jarbas-sample.wav` | “Jarbas!”, pt_BR faber, velocidade 1.05, ruído 0.5 (fora do treino), 3,0 s, a palavra termina em 1,9 s | dispara |
| `ei-jarbas-sample.wav` | “ei Jarbas”, pt_PT tugão, 0.85 / 0.8 | dispara |
| `jarbas-edresson-sample.wav` | “Jarbas?”, pt_BR edresson, 1.22 / 0.5 | dispara |
| `jacare-sample.wav` | “jacaré”, faber 1.05 / 0.5 | não dispara |
| `barbas-sample.wav` | “barbas”, faber 1.05 / 0.5 | não dispara |
| `phrase-sample.wav` | “abre uma sessão do Claude no infra”, 4 s (o e2e da Task 13) | não dispara |

## Como o modelo é treinado

- **Positivos:** “Jarbas”, “Jarbas!/?/.”, “ei Jarbas”, “ô Jarbas”, e “Jarbas, <comando>” / “<frase>, Jarbas”,
  sintetizados pelo Piper com 3 vozes (pt_BR faber, pt_BR edresson, pt_PT tugão) numa grade de velocidade
  (`length_scale`), ruído de fonema (`noise_scale`) e de duração (`noise_w`), e ±4 semitons; mais ~1 400 clipes do eSpeak NG (a DLL e os dados que já vêm no zip do
  Piper, fixado por hash) com ~80 variantes de voz, velocidade, tom e entonação sorteados — robóticos, mas dão
  variedade de locutor, o que três vozes de TTS não dão.
- **Negativos:** palavras parecidas (jacaré, jarro, barbas, já basta, Jarvis, Jardel, Bárbara, garçom…), ~100 frases
  do dia a dia, vozerio (3–6 falas sobrepostas), ruído puro (branco, rosa, marrom, ventilador, teclado, música,
  zumbido de rede) e silêncio digital.
- **Aumentos:** nível da fala de −38 a −12 dBFS, ruído de 3 a 30 dB de SNR, “distância” (passa-baixa + reverberação),
  posição da palavra no clipe sorteada.
- **Rótulos por janela** (ver `train.py`): positivas as janelas que terminam de 1 bloco antes a 6 depois do fim da
  palavra; negativas todas as janelas dos clipes negativos e, nos positivos, as anteriores ao início da palavra e as
  que terminam mais de 26 blocos depois do fim dela (a palavra já saiu da janela de 16 embeddings × 76 quadros);
  as demais (palavra pela metade, ou o seu fim ainda na janela) são ignoradas.
- **Classificador:** 4 MLPs 1536 → 128 → 1 (ReLU) com sementes diferentes, numpy + Adam, BCE com negativos pesando 8×,
  dropout 0,5, ruído gaussiano (σ 0,5) nas entradas padronizadas, 20 épocas; a média dos logits dos 4 é exportada como
  um único MLP 1536 → 512 → 1 com sigmoide (~3 MB), com a padronização dobrada na primeira camada.
- **Teste (o que ele mede e o que não):** `evaluate.py` usa um conjunto separado do `generate.py` cujos **valores**
  de síntese não estão na grade de treino (velocidades 0.85/1.05/1.22, ruído de fonema 0.5/0.8, noise_w 0.75,
  ±0.5/±1.5/±2.5 semitons — intermediários aos do treino), com frases negativas, 3 frases positivas, 3 comandos e 8
  palavras parecidas inéditos, ruído de outra semente, e um fluxo negativo contínuo de mais de 1 h. Mas: as vozes do
  Piper são **as mesmas 3 do treino**, 7 das 10 frases positivas são as do treino, e o fluxo negativo inclui todas
  as palavras parecidas do treino (ressintetizadas). Ou seja, mede novas configurações de vozes conhecidas, não um
  locutor novo; para isso, um modelo por voz treinado **sem** aquela voz (deixa-uma-voz-de-fora) — com a ressalva de
  que os clipes de vozerio e de eSpeak continuam no treino, e o vozerio pode conter a voz excluída.
- **Limiar:** escolhido no próprio conjunto de teste (então os números no limiar são otimistas), pela regra:
  (1) menor limiar com detecção ≥ 90 % e ≤ 0,5 falso/h; (2) senão, menor com ≥ 90 % e ≤ 1/h; (3) senão, entre os
  com ≤ 1/h, o de maior detecção; (4) senão, o maior. A grade vai de 0.300 a 0.950 (passo 0.025).

## Passos (PowerShell, nesta pasta)

1. `py install 3.11` — o Python 3.14 da máquina não roda este stack (numpy 1.26, onnxruntime 1.19).
2. `./setup.ps1` — cria `.venv` e instala `requirements.txt` com `--require-hashes --only-binary :all:` (só wheels
   conferidas; qualquer falha de comando aborta). `./setup.ps1 -Compile` (manutenção) regenera o `requirements.txt`
   a partir do `requirements.in` com `pip-tools`; sem a opção, nunca recompila. `./setup.ps1 -InstallPython` instala o
   Python 3.11 com `py install 3.11` quando ele falta (é o que o botão **Preparar ambiente** do app usa).
3. `.venv\Scripts\python fetch.py` — Piper 2023.11.14-2, as 3 vozes e os 2 extratores do openWakeWord para `.cache/`,
   cada um com SHA-256 conferido (diferente = apaga e aborta).
4. (opcional) gravações suas — ver abaixo.
5. `.venv\Scripts\python generate.py [--user-dir <pasta>]` — antes de tudo reconfere o SHA-256 do zip do Piper e das
   vozes, e cada arquivo extraído (piper.exe, DLLs, espeak-ng-data) contra o CRC do zip; depois ~18 mil clipes em `data/` e o fluxo de teste (~15 min) e os WAVs de
   `fixtures/`. A parte sintética fica em `.cache/synthetic/` e é reaproveitada (ver "Tempo e caches").
6. `.venv\Scripts\python train.py` — os padrões são os do modelo entregue; `out/jarbas.onnx` (~12 min para extrair os
   atributos na primeira vez, que ficam em `.cache/embeddings/`, e ~15 min para os 4 membros, treinados em paralelo
   com `--jobs` = metade dos núcleos lógicos; `--jobs 1` treina um depois do outro, com os mesmos pesos).
7. `.venv\Scripts\python evaluate.py` — a tabela, o limiar, `RESULTS.md` e `out/jarbas-final.onnx` (os mesmos pesos
   com o limiar e os números nos metadados).
8. (opcional) deixa-uma-voz-de-fora, para o `RESULTS.md`: para cada voz `V`,
   `train.py --ensemble 1 --exclude-voice V --out out\lovo-V.onnx` (um membro só, para caber no tempo) e
   `evaluate.py --model out\lovo-V.onnx --voice V --report lovo-V`; depois rode o passo 7 de novo.
9. Copie `out/jarbas-final.onnx` para `apps/desktop/resources/voice/jarbas.onnx`, grave o SHA-256 em
   `jarbas.onnx.sha256`, rode `verify.py --write` (atualiza `fixtures/expected-scores.json`) e `verify.py`.
10. Atualize `WAKE_MODEL_SHA256` em `apps/desktop/src/main/voice/models.ts` (e o teste que o fixa,
    `apps/desktop/test/main/voice-models.test.ts`) com o novo `jarbas.onnx.sha256`; sem isso o modelo retreinado é
    recusado (`voice_engine {wake, verify_failed}`, palavra em erro).

Todo o gerado (`.venv/`, `.cache/`, `data/`, `out/`) é ignorado pelo git.

## Gravações do usuário: pelo app (caminho principal, Voz → Configurar…, Plano 3B.1)

As amostras sintéticas não têm a sua voz, o seu microfone nem a sua sala. Para reforçar, use o assistente de voz do
app (**Voz → Configurar…**, ou sozinho na primeira execução): o passo ③ grava 12–24 clipes de 2 s com dicas de
distância e tom, o passo ④ retreina (**Preparar ambiente** cria o `.venv` com `setup.ps1 -InstallPython` se faltar) e
ativa o modelo novo só se a verificação passar. Detalhes do que o app executa: seção "Pelo app" abaixo.

## Gravações do usuário: à mão (alternativa, `record.py`)

Sem o app (ou para treinar o modelo do repositório):

1. `.venv\Scripts\python record.py --list` (dispositivos de entrada) e
   `.venv\Scripts\python record.py --count 25 [--device N]` — grava clipes de 2 s, alternando “Jarbas”, “ei Jarbas”,
   “Jarbas!”…, em `~/jarbas-wakeword-recordings` (ou `--out`; o script **recusa** uma pasta dentro do repositório).
   Varie a distância (perto, 1 m, do outro lado da mesa) e o tom. 20–30 clipes bastam.
2. `generate.py --user-dir %USERPROFILE%\jarbas-wakeword-recordings` — cada gravação vira 12 clipes (ruído, distância,
   ±1 semitom) no treino/validação (nunca no teste, que continua 100 % sintético e comparável).
3. Passos 6, 7, 9 e 10. As gravações nunca vão para o git nem saem da máquina.

## Pelo app (Voz → Configurar…, Plano 3B.1)

O assistente de voz grava os clipes em `~/jarbas-wakeword-recordings/<AAAAMMDD-HHMMSS>/NN.wav` (16 kHz, 16 bit, mono,
com um `index.json`) e chama **só** `run_pipeline.py`:

    .venv\Scripts\python run_pipeline.py --user-dir <pasta da sessão> --out <dataDir>\voice\wake\tmp-<12 hex> --json-progress

que encadeia `fetch.py` → `generate.py --user-dir … --no-fixtures` → `train.py --out …` → `evaluate.py --out-dir …` →
`verify.py --model <out>\jarbas-user.onnx --threshold 0.95 --json --no-expected`, imprime uma linha JSON por etapa
(`{"step","pct","detail"}`) e termina com `{"step":"done",…,"result":{"verify_ok",…,"sha256"}}`. Sai 0 só se a
verificação passou. O app só ativa o modelo se a verificação passou **e** o SHA-256 do arquivo é o informado, e grava
o pino em `voice-settings.json` (o `WAKE_MODEL_SHA256` do modelo do repositório não muda). Os clipes derivados das
gravações que o `generate.py` põe em `data/` são marcados com `data/.user-derived`: o "apagar todos" do app os remove.
Teste: `run_pipeline.py --dry-run --self-test` (não treina; o "modelo" é uma cópia do do repositório; confere também
a chave de entradas do `generate.py` e o cache de atributos). Cada linha de progresso também vai para o stderr (o
`train.log` do app) com a hora, e cada etapa imprime `[run_pipeline] <etapa> took N s`; no fim,
`[run_pipeline] timings: …`.

## Tempo e caches

Medido nesta máquina (i7-7700K, 4 núcleos/8 threads, só CPU), `run_pipeline.py` com 12–13 gravações:

| etapa | antes (log do app, 2026-10-09) | primeira execução (caches vazios) | execuções seguintes (gravações novas) |
|---|---|---|---|
| `generate.py` | 16,7 min | 15,3 min | 0,9 min (1 s com as mesmas gravações) |
| `train.py` — atributos | 10,8 min | ~11 min | segundos (só os clipes das gravações) |
| `train.py` — 4 membros | 17,4 min (um depois do outro) | ~15 min (em paralelo) | ~13 min (etapa `train` inteira) |
| `evaluate.py` | morto pelo timeout de 45 min após 8 s (precisaria ~2,5 min) | 1,8 min | 13 s |
| total | > 45 min (timeout) | 43,9 min | **14,2 min** |

O tempo que sobra é o treino dos 4 membros (numpy na CPU, limitado pela memória: em paralelo cada época leva ~20 s
em vez de ~16 s sozinha, então 4 processos rendem ~1,4×, não 4×). Se precisar de menos: `--ensemble 2` (muda o
modelo, não foi medido).

O que é reaproveitado (nada disto vem das gravações; o "apagar todos" do app não mexe em `.cache/`):
- `.cache/synthetic/` — a parte sintética do `generate.py` (clipes de treino/validação e de teste, o fluxo negativo),
  com a chave dos fontes `generate.py`, `common.py` e `fetch.py` (os pinos). Mudou um deles, ela é refeita (~15 min);
  `generate.py --no-cache` força. Os clipes das gravações (RNG próprio, semente fixa) são acrescentados depois dela em
  `data/`. `data/clips.npz` guarda a chave das entradas (parte sintética + nome e SHA-256 de cada gravação) e o SHA-256
  do manifesto e do fluxo: se tudo bate, o `generate.py` não faz nada (retomar depois de uma falha no treino).
- `.cache/embeddings/train.npz` e `test.npz` — os atributos dos clipes sintéticos, por conteúdo (hash das amostras);
  `stream.npz` — os do fluxo negativo, pela chave do SHA-256 do fluxo só (antes a chave incluía o `clips.npz`, que muda a
  cada retreino com gravações, e o fluxo de 1 h era refeito sempre). Os clipes das gravações são extraídos de novo a
  cada execução (segundos) e só ficam em `data/features-train.npz` (apagado pelo app).
- Disco: `.cache/synthetic/` ~1,9 GB e `.cache/embeddings/` ~0,3 GB, além de `data/`.

Não foi adotado: avaliar só 15 min do fluxo (`--quick`) — com o cache a avaliação completa de 1,08 h leva segundos,
então a estimativa mais ruidosa não compraria nada; nem mais threads no onnxruntime (a extração já usa 7 processos de
uma thread cada, o que ocupa a CPU toda).

Próximo passo possível (não feito): `onnxruntime-directml` (ou CUDA) para a extração de atributos na GTX 1080 — só
pesa na primeira execução (~11 min de CPU; numa GPU deve cair para 1–2 min, mas o modelo de mel roda um bloco por vez
e não aproveita bem a GPU); o treino dos membros (numpy) não usaria a GPU sem trocar de biblioteca.

## Se as metas não forem atingidas

Metas (spec §2/§8, brief da Task 12): **≥ 90 % de detecção** nos positivos fora do treino e **≤ 1 falso disparo por
hora** no fluxo negativo. Se o `RESULTS.md` disser “FORA das metas”: grave as amostras do usuário; mais negativos
difíceis (`CONFUSABLE` em `generate.py`) e `--neg-weight` maior se os falsos disparos forem altos; mais variedade
de positivos (`ESPEAK_POS_CONFIGS`) e `--pos-after` maior se a detecção for baixa. Nunca relaxe a regra das duas
detecções seguidas.

## Licença

Os extratores do openWakeWord (`melspectrogram.onnx`, `embedding_model.onnx`) são **CC BY-NC-SA 4.0**. O `jarbas.onnx`
é treinado sobre os atributos deles e é distribuído junto com eles, então **herda a restrição não comercial** (e o
compartilhamento pela mesma licença): o Jarbas é um projeto pessoal, sem uso comercial. Piper é MIT; as vozes seguem
os cartões de modelo de cada uma (faber, edresson e tugão); eSpeak NG é GPL-3.0 e só é executado aqui, no treino
(nada dele vai para o app).

## Modelo de fábrica (muitos locutores) — `generate_factory.py` / `train_factory.py` / `evaluate_factory.py`

O `jarbas.onnx` entregue desde 2026-11-02 vem de um conjunto bem maior (dezenas de vozes Piper, centenas de locutores,
aumentos fortes) e é medido só em locutores/motores que o treino nunca viu. Os extratores e o contrato de entrada acima
não mudam; o app roda o mesmo tipo de grafo. O fluxo "gravar a própria voz e retreinar" (`run_pipeline.py`) continua
igual. Números e receita completa: [RESULTS.md](RESULTS.md) (71 % de detecção em locutores novos, 0,9 falso/h).

1. `./setup.ps1`, depois `.venv\Scripts\python -m pip install --require-hashes --only-binary :all: --extra-index-url https://download.pytorch.org/whl/cu121 -r requirements-gpu.txt` (PyTorch com CUDA; ~2,4 GB).
2. `.venv\Scripts\python fetch.py` e `.venv\Scripts\python voices_extra.py` (as vozes extras, SHA-256 conferidos; ~1,5 GB).
3. Vozes do Windows (só teste/SAPI): `.venv\Scripts\python dump_sapi_items.py`, depois
   `sapi_synth.ps1 -TextsFile .cache\factory\sapi_items.json -OutDir .cache\factory\sapi` e
   `sapi_synth.ps1 -TextsFile .cache\factory\sapi_items_train.json -OutDir .cache\factory\sapi_train -Rates -3,-1,1,3`.
4. `.venv\Scripts\python generate_factory.py --workers 7`, depois `--round 1` (mais treino, sementes novas),
   `--neg` (clipes longos de negativos) e `--streams` (fluxos negativos de validação e teste). Retomável: shards prontos
   são pulados. ~4,5 h de CPU nesta máquina. Tudo em `.cache/factory/` (ignorado pelo git).
5. `.venv\Scripts\python train_factory.py --epochs 40 --hidden 1024 256 --dropout 0.5 --neg-weight 8 --input-noise 0.5 --decay 1e-2 --seed 3 --out out\factory5.onnx`
6. `.venv\Scripts\python evaluate_factory.py --model out\factory5.onnx --model <outro.onnx> --calibrate out\factory5-final.onnx`
   (compara vários modelos nos mesmos conjuntos; escolhe o limiar na validação e escreve o modelo com o limiar levado a 0.95).
7. Copiar para `apps/desktop/resources/voice/jarbas.onnx`, atualizar `jarbas.onnx.sha256` e `WAKE_MODEL_SHA256`
   (`apps/desktop/src/main/voice/models.ts` e o teste), `verify.py --write`.

## Resultados do modelo anterior (detalhes em [RESULTS.md](RESULTS.md))

Modelo entregue: `jarbas.onnx` sha256 `1051a65e32b9ccbead331717f5cb31db83c2536464c04bc8da4b6d6ac366fbba`,
**limiar 0.95**, só dados sintéticos. Medido como o app roda (duas detecções seguidas, 2 s de refratário):

| medida | valor | meta |
|---|---|---|
| detecção, 702 positivos com valores de síntese fora da grade de treino (as mesmas 3 vozes do treino; limiar escolhido neste mesmo conjunto, logo otimista) | **83,6 %** (falso-negativo 16,4 %) | ≥ 90 % — **não atingida** |
| … só as vozes pt_BR (faber + edresson) | 91,0 % | |
| … só a voz pt_PT (tugão) | 68,8 % | |
| falsos disparos, fluxo negativo contínuo de 1,08 h (fala, palavras parecidas, ruído, vozerio, silêncio) | **0,92 / h** (1 único disparo: “Carlos”, pt_PT — estimativa ruidosa) | ≤ 1 / h — atingida |
| voz PT-BR **nunca vista** no treino (deixa-uma-voz-de-fora), no limiar 0.95 | 40–45 % | |

Com limiares mais baixos a detecção sobe (90,7 % a 0.85, 95,2 % a 0.50), mas os falsos disparos também (3,7/h e
7,4/h). O limiar 0.95 é o teto do `wakeThreshold()` do app: sensibilidade acima de 0,5 o baixa
(`0.95 + (0.5 − s) × 0.6`), abaixo de 0,5 ele fica em 0.95.

Conclusão honesta: com três vozes de TTS (mais eSpeak), o modelo reconhece bem as vozes que viu e mal uma voz nova.
Para a voz real do usuário, gravar os clipes e retreinar pelo assistente do app (Voz → Configurar…; `record.py` como
alternativa) é o próximo passo esperado; a medição
real de 1 h no escritório é o passo manual da Task 15.

Tempo de máquina (i7-7700K, só CPU; a GTX 1080 não é usada): veja "Tempo e caches" acima.
