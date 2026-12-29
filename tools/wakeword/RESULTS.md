# Palavra de ativação “Jarbas” — resultados medidos

## Modelo de fábrica atual (2026-11-02, branch `feat/palavra-fabrica`)

`apps/desktop/resources/voice/jarbas.onnx`, sha256 `6d8df55d550f15d960f79fc110f7428e08534851d12460d3d81b46e3fe574eec`,
limiar **0.95** (metadado `jarbas.threshold`). O limiar escolhido na validação (0.99 do modelo cru) foi levado a 0.95
deslocando o viés da última camada (`evaluate_factory.py --calibrate`), então `WAKE_THRESHOLD` do app não mudou. Só dados
sintéticos; nenhuma gravação do usuário (`~/jarbas-wakeword-recordings`, `%APPDATA%\jarbas`) foi lida, nem para medir.

**Meta pedida:** ≥ 85 % de detecção em vozes nunca vistas e ≤ 1 disparo falso/h. **Resultado: a detecção NÃO atingiu a
meta (71,0 %); os falsos sim (0,90/h).** É ~7× o modelo anterior no mesmo conjunto (10,3 %), mas, por não atingir a meta,
a gravação da própria voz **continua recomendada** — não foi tornada opcional no app.

### Números (mesmas amostras; medidos como o app roda: duas detecções seguidas, 2 s de refratário)

Limiar escolhido no conjunto de **validação** (locutores distintos dos de teste); números reportados no **teste**.

| | detecção (teste) | falsos/h (teste, 1,11 h) | detecção (val) | falsos/h (val, 1,03 h) |
|---|---|---|---|---|
| **novo, limiar 0.95** | **71,0 %** (1 652 positivos) | **0,90** (1 evento) | 70,2 % | 0,97 |
| anterior, no limiar entregue 0.95 | 6,1 % | 0,00 | 5,0 % | 0,97 |
| anterior, no melhor limiar da validação (0.85) | 10,3 % | 0,00 | 8,4 % | 0,97 |

Novo modelo, outros limiares no teste: 0.925 → 72,9 % com 0,90 falso/h. Tabelas completas: `evaluate_factory.py`.

Detecção no teste por grupo (novo; anterior entre parênteses no fim):

| grupo | clipes | novo | anterior |
|---|---|---|---|
| Piper es/en, pronúncia nativa, locutores novos | 286 | 76,2 % | 19,9 % |
| Piper outras línguas com fonemas pt-BR, locutores novos | 1 170 | 70,3 % | 5,7 % |
| Piper pt_BR nativa nunca vista (jeff) — **só 26 clipes, inconclusivo** | 26 | 38,5 % | 7,7 % |
| Windows OneCore Daniel + Maria (pt-BR, outro motor de TTS) | 170 | 72,4 % | 25,9 % |
| tipo “Jarbas, <comando>” | 178 | 64,6 % | 8,4 % |
| tipo “<prefixo> Jarbas” | 256 | 75,4 % | 11,3 % |

**Por que o anterior vai tão mal aqui:** ele só viu 3 vozes e ruído sintético simples; este teste tem locutores novos,
reverberação, microfone limitado em banda e ruído/música/TV de 0 a 30 dB de SNR. Nos números do próprio conjunto dele
(abaixo) ele tinha 83,6 %, mas em vozes que já conhecia.

### Receita (tudo em `tools/wakeword`, semente fixa por job)

- Ferramentas: Python 3.11, numpy 1.26.4, scipy 1.13.1, onnxruntime 1.19.2, onnx 1.16.2 (`requirements.txt`) + PyTorch
  2.5.1+cu121 (`requirements-gpu.txt`, hashes fixados). Extratores openWakeWord v0.5.1 inalterados (o app não muda).
- **Vozes** (`voices_extra.py`; repositório oficial rhasspy/piper-voices no mesmo commit fixado por `fetch.py`, SHA-256
  de cada arquivo): vozes Piper pt_BR faber, edresson, cadu, jeff; pt_PT tugão; es_ES davefx, mls_10246, mls_9972,
  sharvard, carlfm; es_MX ald, claude; es_AR daniela; en_GB vctk (109 locutores), aru, semaine, alan, alba, cori,
  jenny_dioco, northern_english_male, southern_english_female; en_US libritts_r (160 de 904 locutores), l2arctic,
  arctic, ryan, lessac, amy, joe, john, kusal, norman, hfc_male, hfc_female, kathleen, bryce, sam (`mike` falha sempre
  no piper.exe e ficou de fora). As vozes não portuguesas dizem “Jarbas” de dois jeitos: pronúncia nativa (sotaque) e com
  **fonemas pt-BR** (cópia derivada do `.onnx.json` com `espeak.voice = pt-br`, em `.cache/factory/configs`).
  Jobs (locutor × fonemizador): 388 de treino na rodada 0 (+ 424 na rodada 1), 38 de validação, 57 de teste.
- **Divisão por locutor** (nenhum locutor de validação/teste aparece no treino): vozes inteiras de teste = pt_BR jeff,
  es_ES sharvard, es_MX claude, en_GB alan e northern_english_male, en_US kusal, amy e hfc_female; de validação =
  en_US lessac e joe, en_GB alba, es_MX ald; nas vozes com vários locutores, 11 % dos locutores (ordem por hash) são
  teste e 7 % validação. Motor de TTS **diferente**: Windows OneCore Daniel e Maria (pt-BR) são só teste; SAPI Maria e
  Zira (desktop) treinam, com frases de treino. Frases: 80/10/10 por hash (`factory_text.py`); palavras parecidas só de
  teste (“Jabaquara”, “carbonara”, “Jairo”, “Jaime”, “Gaspar”…) nunca treinam.
- **Positivos:** “Jarbas” + 12 variações (“ei Jarbas”, “ô Jarbas”, “oi Jarbas”, “Jarbas,”…), “Jarbas, <comando>”,
  “<prefixo> Jarbas”. **“Jarvis” não entra** nem como positivo nem como negativo.
- **Negativos difíceis:** jamais, jarras, jarros, javas, jabás, jantas, juras, barcas, garças, Jair, Marcas e ~50 outras;
  frases do dia a dia (modelos de frase + `docs/` do repositório, sem as que citam Jarbas/Jarvis); 8 motores eSpeak NG;
  “TV” (fala sobre música/vozerio a −3…8 dB); clipes longos de ~20 s com 4–7 frases e palavras parecidas em sequência
  sobre música/vozerio/ruído (3 por locutor de treino).
- **Aumentos** (`factory_audio.py`): velocidade 0.8–1.25 (`length_scale`) e ruído de fonema/duração; tom ±3,5 semitons;
  reverberação por RIR sintética (RT60 0,15–0,9 s, reflexões iniciais, 50 %); microfone (passa-faixa 60–400 Hz /
  2,8–7,5 kHz, 8 % “telefone”, 20 % saturação; 60 %); nível −40…−10 dBFS; fundo (85 %): branco, rosa, marrom,
  ventilador, teclado, zumbido de rede, música (acordes, melodia, bumbo), vozerio de outros locutores, a 0–30 dB de SNR.
- **Tamanho do treino:** 49 901 clipes (1 030 513 janelas, 172 552 positivas); validação 1 824 clipes (26 342 janelas).
- **Classificador:** MLP 1536 → 1024 → 256 → 1 (ReLU, sigmoide), padronização dobrada na 1ª camada (o app roda o mesmo
  tipo de grafo: `Reshape/MatMul/Add/Relu/Sigmoid`), AdamW lr 2e-3 (OneCycle), weight decay 1e-2, dropout 0,5, ruído
  gaussiano 0,5 nas entradas padronizadas, peso 8 nos negativos, 40 épocas, lote 4096, semente 3, GTX 1080:
  `train_factory.py --epochs 40 --hidden 1024 256 --dropout 0.5 --neg-weight 8 --input-noise 0.5 --decay 1e-2 --seed 3`.
- **Rótulos por janela:** os de `train.py` (positivas de 1 bloco antes a 6 depois do fim da palavra).
- **Teste:** `evaluate_factory.py`; fluxos negativos contínuos de 1,03 h (val) e 1,11 h (teste) montados com locutores
  nunca vistos: fala (20 % palavras parecidas), ruído, música, vozerio, “TV”, silêncio. Positivos: 988 (val) /
  1 652 (teste) clipes de locutores nunca vistos, com os mesmos aumentos e sementes diferentes.
- Tempo: geração de dados ~4,5 h de relógio (CPU, 7 processos), treino final 6,7 min na GPU (~30 min somando as
  tentativas), avaliação ~3 min.

### Outras tentativas (mesmos dados, teste, limiar escolhido na validação)

| modelo | detecção | falsos/h |
|---|---|---|
| 768→192, dropout 0,4, peso 4 (`factory4`) | 74,3 % (limiar 0.995) | 2,70 |
| 1024→256, dropout 0,5, peso 8 (**entregue**, `factory5`) | 71,0 % | 0,90 |

### Limites (leia antes de confiar)

- **Detecção 71 %, abaixo da meta de 85 %.** Tudo é voz sintética; voz, microfone e sala reais não foram medidos (as
  gravações do usuário não foram tocadas). O número real pode ser maior ou menor.
- **Falsos/h vêm de 1 evento em 1,11 h** (a “fala” do fluxo tem 20 % de palavras parecidas, mais do que uma conversa
  comum; ruído, música e TV sintéticos não são a TV real): estimativa ruidosa. O modelo anterior teve 0 eventos, mas
  quase não dispara (10 %); o novo tem 1 evento a mais no teste (0,90/h contra 0).
- Voz pt_BR nativa nunca vista (jeff) tem só 26 clipes: o 38,5 % é inconclusivo.
- Validação e teste vêm do mesmo gerador (mesmas famílias de ruído e de aumento); só os locutores/motores e as palavras
  parecidas de teste são diferentes.
- Licença: igual ao modelo anterior (derivado dos extratores CC BY-NC-SA 4.0 do openWakeWord): uso não comercial.

---

## Modelo anterior (sha256 `1051a65e32b9ccbead331717f5cb31db83c2536464c04bc8da4b6d6ac366fbba`), mantido como referência

Medido pelo `evaluate.py` antigo (conjunto de teste do `generate.py`, as 3 mesmas vozes do treino):


Modelo: `apps/desktop/resources/voice/jarbas.onnx` (sha256 `1051a65e32b9ccbead331717f5cb31db83c2536464c04bc8da4b6d6ac366fbba`), treinado só com amostras sintéticas
(Piper: pt_BR faber, pt_BR edresson, pt_PT tugão; eSpeak NG com ~80 variantes de voz; nenhuma gravação do usuário).

Medido por `evaluate.py` exatamente como o app roda (streaming desde o reset, duas detecções seguidas = 160 ms,
2 s de refratário) sobre o conjunto de teste do `generate.py`. O que é e o que não é inédito nele:
- inédito: os **valores** de síntese (velocidades 0.85/1.05/1.22, ruído de fonema 0.5/0.8, noise_w 0.75, tons de
  ±0.5/±1.5/±2.5 semitons — intermediários aos da grade de treino), 3 das 10 frases positivas (“oi Jarbas”,
  “e aí, Jarbas?”, “Jarbas…”), os 3 comandos depois de “Jarbas”, as ~60 frases negativas, 8 palavras parecidas
  (“já bastava”, “Jabaquara”, “carbonara”…) e a semente dos ruídos;
- **não** inédito: as **mesmas 3 vozes do Piper** do treino; 7 das 10 frases positivas são as do treino; e o fluxo
  negativo inclui todas as palavras parecidas do treino (ressintetizadas com os valores de teste).
  Ou seja: mede a generalização para novas configurações das vozes conhecidas, não para um locutor novo (para isso,
  veja a seção “Voz nunca vista”).

- Positivos: 702 clipes (“Jarbas”, “ei Jarbas”, “oi Jarbas”, “e aí, Jarbas?”, “Jarbas, <comando>”…; limpos, com ruído, e com distância).
- Fluxo negativo contínuo: 1.08 h — fala 35 min (frases PT-BR/PT-PT e palavras parecidas: jacaré, jarro,
  barbas, já basta, Jarvis, Jabaquara…), ruído 17 min (branco, rosa, marrom, ventilador, teclado, música, zumbido),
  vozerio 9 min, silêncio digital 4 min.

| limiar | detecção | falsos disparos/hora |
|---|---|---|
| 0.300 | 97.0 % | 11.07 |
| 0.325 | 96.7 % | 10.15 |
| 0.350 | 96.7 % | 10.15 |
| 0.375 | 96.7 % | 8.30 |
| 0.400 | 96.4 % | 8.30 |
| 0.425 | 95.9 % | 7.38 |
| 0.450 | 95.6 % | 7.38 |
| 0.475 | 95.4 % | 7.38 |
| 0.500 | 95.2 % | 7.38 |
| 0.525 | 94.9 % | 6.46 |
| 0.550 | 94.7 % | 6.46 |
| 0.575 | 94.7 % | 6.46 |
| 0.600 | 94.6 % | 5.54 |
| 0.625 | 94.4 % | 5.54 |
| 0.650 | 94.3 % | 5.54 |
| 0.675 | 93.9 % | 5.54 |
| 0.700 | 93.6 % | 4.61 |
| 0.725 | 93.4 % | 4.61 |
| 0.750 | 93.3 % | 4.61 |
| 0.775 | 93.2 % | 3.69 |
| 0.800 | 92.7 % | 3.69 |
| 0.825 | 91.9 % | 3.69 |
| 0.850 | 90.7 % | 3.69 |
| 0.875 | 89.7 % | 3.69 |
| 0.900 | 88.9 % | 2.77 |
| 0.925 | 86.6 % | 2.77 |
| 0.950 | 83.6 % | 0.92 |

**Limiar escolhido: 0.950** — detecção 83.6 %, 0.92 falsos disparos/hora (FORA das metas: veja o README, seção “Se as metas não forem atingidas”).
Regra da escolha (em ordem, na grade 0.300–0.950, passo 0.025): (1) o menor limiar com detecção ≥ 90 % e
≤ 0,5 falso/h (metade da meta, como margem); (2) senão, o menor com detecção ≥ 90 % e ≤ 1 falso/h; (3) senão,
entre os limiares com ≤ 1 falso/h, o de **maior detecção** (empate: o menor limiar); (4) senão, o maior limiar.
Aqui valeu a regra (3).

Detecção no limiar escolhido, por grupo:

| grupo | clipes | detecção |
|---|---|---|
| tipo followed | 162 | 76.5 % |
| tipo synthetic | 540 | 85.7 % |
| voz pt_BR-edresson-low | 234 | 95.3 % |
| voz pt_BR-faber-medium | 234 | 86.8 % |
| voz pt_PT-tugao-medium | 234 | 68.8 % |
| vozes pt_BR (faber + edresson) | 468 | 91.0 % |

Disparos antes da palavra (no trecho de entrada dos clipes positivos): 0.

Falsos disparos no fluxo negativo, no limiar escolhido:

- 59.6 min — speech: pt_PT-tugao-medium: Carlos

### Voz nunca vista (deixa-uma-voz-de-fora)

Mesmo procedimento, com um modelo treinado **sem** uma das três vozes do Piper (um membro só, não o conjunto
de 4) e testado só nos positivos dela (o fluxo negativo é o mesmo, com as três vozes). Mede a generalização
para um locutor novo — o caso real do usuário. Ressalva: só os clipes rotulados com a voz excluída saem do
treino; os clipes de vozerio (falas sobrepostas sorteadas de todas as vozes) e os de eSpeak continuam, então a
voz excluída ainda aparece um pouco nos negativos de vozerio.

| voz fora do treino | detecção no limiar final | falsos/h | detecção a 0.70 | falsos/h | detecção a 0.50 | falsos/h |
|---|---|---|---|---|---|---|
| pt_BR-edresson-low | 44.9 % | 1.85 | 67.1 % | 3.69 | 75.6 % | 9.23 |
| pt_BR-faber-medium | 40.2 % | 0.92 | 63.7 % | 4.61 | 76.5 % | 10.15 |
| pt_PT-tugao-medium | 2.1 % | 0.00 | 6.4 % | 0.92 | 7.7 % | 1.85 |

Leitura: com só três vozes de TTS, uma voz nova é detectada bem menos (PT-BR: ~40–45 % no limiar final, ~75 %
a 0.50 com ~10 falsos/h); o sotaque europeu nunca visto quase não é detectado. Espere o mesmo com a voz real:
grave 20–30 clipes (`record.py`) e retreine antes de confiar na palavra; as palmas continuam como alternativa.

### Limites desta medição

- Tudo é sintético: três vozes de TTS, ruídos gerados. A voz real do usuário, o microfone e a sala não estão aqui;
  a medição real (escritório, 1 h de uso normal) é o passo manual do Plano 3B, Task 15. Gravar 20–30 clipes
  (`record.py`) e retreinar com `--user-dir` é o caminho previsto se a detecção real ficar baixa.
- **Otimista:** o limiar foi escolhido olhando para este mesmo conjunto de teste em que os números são
  reportados (não há um conjunto separado só para escolher o limiar); os números no limiar escolhido tendem a
  ser melhores do que num conjunto novo.
- O limiar escolhido (0.950) é o **teto da grade** de limiares testados (0.300–0.950): acima dele nada foi medido.
- Falsos disparos por hora vêm de poucos eventos: 1 em 1.08 h → 0.92/h. Com tão poucos eventos a estimativa é ruidosa (1 evento a mais ou a menos muda 0.92/h).
- Os números acima são do Python (`onnxruntime`); `verify.py` imprime os escores dos WAVs de `fixtures/` para
  conferir a cópia TypeScript do pipeline (Task 7/13) contra estes.
