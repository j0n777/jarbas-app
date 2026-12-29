"""Measures a trained model the way the app runs it (streaming from reset, two detections in a row, 2 s refractory)
on the held-out test pool that generate.py built with settings never used in training:
  - detection rate: share of test positive clips that trigger at or after the start of the wake word;
  - false triggers per hour on the continuous >= 1 h negative stream (speech, confusables, noise, babble, silence).
Default: evaluates out/jarbas.onnx, picks the threshold, writes RESULTS.md and out/jarbas-final.onnx (the same
weights with the threshold and the measured numbers in its metadata). --report NAME only saves out/NAME.json (used for
the leave-one-voice-out runs, which RESULTS.md then includes)."""
from __future__ import annotations

import argparse
import hashlib
import json
import pathlib

import numpy as np
import onnx

from common import CHUNK, DATA, EMBED_CACHE, EMBEDDINGS, HERE, NEEDED, OUT, REFRACTORY, SR, Classifier, embed_cached, embed_many, features_tag, load_16k, load_clips, sha256, windows

THRESHOLDS = [round(float(t), 3) for t in np.arange(0.3, 0.951, 0.025)]
MAX_FPH = 1.0
MIN_RECALL = 0.9


def trigger_chunks(scores: np.ndarray, threshold: float) -> list[int]:
    """Chunk indices where ConsecutiveTrigger fires."""
    run = quiet = 0
    out = []
    for i, s in enumerate(scores):
        if quiet > 0:
            quiet -= 1
            continue
        run = run + 1 if s >= threshold else 0
        if run >= NEEDED:
            out.append(i)
            run = 0
            quiet = REFRACTORY
    return out


def scores_of(cls: Classifier, emb: np.ndarray) -> np.ndarray:
    lead = min(len(emb), EMBEDDINGS - 1)
    return np.concatenate([np.zeros(lead, np.float32), cls.scores(windows(emb))])


def test_features() -> tuple[list[dict], list[np.ndarray], np.ndarray, dict]:
    rows = [json.loads(line) for line in (DATA / "manifest.jsonl").open(encoding="utf-8")]
    pos = [r for r in rows if r["split"] == "test" and r["label"] == 1]
    stream_path = DATA / "test" / "negative-stream.wav"
    meta = json.loads((DATA / "test" / "negative-stream.json").read_text(encoding="utf-8"))
    # caches (.cache/embeddings): the test clips are all synthetic (content-addressed, test.npz) and the stream is
    # keyed by its own SHA-256 only, so a retrain with new recordings (a new clips.npz) recomputes neither
    clips = load_clips(DATA / "clips.npz")
    pe = embed_cached([clips[r["index"]] for r in pos], EMBED_CACHE / "test.npz")
    return pos, pe, stream_embeddings(stream_path), meta


def stream_embeddings(stream_path: pathlib.Path) -> np.ndarray:
    key = hashlib.sha256((sha256(stream_path) + "|" + features_tag()).encode()).hexdigest()
    cache = EMBED_CACHE / "stream.npz"
    if cache.exists():
        try:
            with np.load(cache, allow_pickle=False) as z:
                if str(z["key"]) == key:
                    print("stream embeddings from the cache", flush=True)
                    return z["stream_emb"]
        except (OSError, KeyError, ValueError):
            pass
    stream = load_16k(stream_path)
    # the stream is one continuous run (like the app between resets); split into 10-min pieces only for parallelism,
    # each piece re-warmed with the 3 s that precede it so its embeddings match the continuous run. chunksize=1: one
    # piece per worker (with the default 16 they all queued on one worker, ~4 min instead of ~1)
    piece = 600 * SR // CHUNK * CHUNK
    warm = 3 * SR // CHUNK * CHUNK
    starts = list(range(0, len(stream) // CHUNK * CHUNK, piece))
    out = embed_many([stream[max(0, s - warm) : s + piece] for s in starts], chunksize=1)
    stream_emb = np.concatenate([e[(warm // CHUNK if s > 0 else 0) :] for e, s in zip(out, starts)])
    EMBED_CACHE.mkdir(parents=True, exist_ok=True)
    tmp = cache.with_name("stream.tmp.npz")
    np.savez(tmp, stream_emb=stream_emb, key=np.array(key))
    tmp.replace(cache)
    return stream_emb


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--model", type=pathlib.Path, default=OUT / "jarbas.onnx")
    p.add_argument("--report", default=None, help="only save out/<report>.json (no RESULTS.md, no final model)")
    p.add_argument("--voice", default=None, help="restrict the positives to this voice (leave-one-voice-out)")
    p.add_argument("--out-dir", type=pathlib.Path, default=None, help="write jarbas-final.onnx, final.json and RESULTS.md here (run_pipeline.py) instead of out/ and this folder")
    args = p.parse_args()

    cls = Classifier(args.model)
    pos, pos_emb, stream_emb, meta = test_features()
    if args.voice:
        keep = [i for i, r in enumerate(pos) if r["voice"] == args.voice]
        pos = [pos[i] for i in keep]
        pos_emb = [pos_emb[i] for i in keep]
    pos_scores = [scores_of(cls, e) for e in pos_emb]
    neg_scores = scores_of(cls, stream_emb)
    hours = len(stream_emb) * CHUNK / SR / 3600

    def recall_of(t: float, subset=None) -> float:
        idx = range(len(pos)) if subset is None else subset
        hits = [any(c >= int(pos[i]["start"] * SR) // CHUNK for c in trigger_chunks(pos_scores[i], t)) for i in idx]
        return float(np.mean(hits)) if hits else float("nan")

    table = [(t, recall_of(t), len(trigger_chunks(neg_scores, t)) / hours) for t in THRESHOLDS]
    ok = [row for row in table if row[2] <= MAX_FPH and row[1] >= MIN_RECALL]
    margin = [row for row in ok if row[2] <= MAX_FPH / 2]
    if margin:
        chosen = min(margin, key=lambda row: row[0])
    elif ok:
        chosen = min(ok, key=lambda row: row[0])
    else:
        within = [row for row in table if row[2] <= MAX_FPH]
        chosen = max(within, key=lambda row: row[1]) if within else table[-1]
    t = chosen[0]

    groups: dict[str, list[int]] = {}
    for i, r in enumerate(pos):
        groups.setdefault(f"voz {r['voice']}", []).append(i)
        groups.setdefault(f"tipo {r['kind']}", []).append(i)
        if r["voice"].startswith("pt_BR"):
            groups.setdefault("vozes pt_BR (faber + edresson)", []).append(i)
    breakdown = {k: (len(v), recall_of(t, v)) for k, v in sorted(groups.items())}
    # what the false triggers were (segment of the stream each one fell in)
    segs = meta["segments"]
    seg_at = np.array([s["at"] for s in segs])
    fp_what = []
    for c in trigger_chunks(neg_scores, t):
        sec = (c + 1) * CHUNK / SR
        s = segs[int(np.searchsorted(seg_at, sec, side="right") - 1)]
        fp_what.append(f"{sec / 60:.1f} min — {s['kind']}{': ' + s['what'] if s['what'] else ''}")
    # lead-in triggers in positive clips (before the wake word) count against the model, not for it
    early = sum(any(c < int(r["start"] * SR) // CHUNK for c in trigger_chunks(s, t)) for r, s in zip(pos, pos_scores))

    report = {
        "model": str(args.model.name),
        "sha256": sha256(args.model),
        "positives": len(pos),
        "hours": hours,
        "table": table,
        "threshold": t,
        "recall": chosen[1],
        "fph": chosen[2],
        "meets": bool(ok),
        "breakdown": breakdown,
        "false_triggers": fp_what,
        "early": early,
        "voice": args.voice,
    }
    for row in table:
        print(f"threshold {row[0]:.3f}: detection {row[1] * 100:5.1f} %  false/h {row[2]:.2f}")
    print(f"chosen {t:.3f}: detection {chosen[1] * 100:.1f} %, {chosen[2]:.2f} false triggers/h, meets targets: {bool(ok)}")
    for k, (n, rec) in breakdown.items():
        print(f"  {k}: {rec * 100:.1f} % of {n}")
    print("false triggers:", *fp_what, sep="\n  ")
    OUT.mkdir(parents=True, exist_ok=True)
    if args.report:
        (OUT / f"{args.report}.json").write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
        return

    out_dir = args.out_dir if args.out_dir is not None else OUT
    out_dir.mkdir(parents=True, exist_ok=True)
    final = out_dir / "jarbas-final.onnx"
    model = onnx.load(str(args.model))
    for k, v in {
        "jarbas.threshold": f"{t:.3f}",
        "jarbas.measured": json.dumps({"detection": round(chosen[1], 4), "false_per_hour": round(chosen[2], 3), "positives": len(pos), "negative_hours": round(hours, 3)}),
    }.items():
        model.metadata_props.add(key=k, value=v)
    onnx.save(model, str(final))
    final_cls = Classifier(final)
    probe = windows(stream_emb[:400])
    assert np.array_equal(final_cls.scores(probe), cls.scores(probe)), "metadata changed the scores"
    report["final_sha256"] = sha256(final)
    (out_dir / "final.json").write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")
    write_results(report, meta, (out_dir / "RESULTS.md") if args.out_dir is not None else HERE / "RESULTS.md")
    print("final model:", final, report["final_sha256"])
    print(f"WAKE_THRESHOLD = {t:.3f}")


def write_results(r: dict, meta: dict, dest: pathlib.Path) -> None:
    lovo = sorted(OUT.glob("lovo-*.json"))
    parts = meta["parts"]
    lines = [
        "# Palavra de ativação “Jarbas” — resultados medidos",
        "",
        f"Modelo: `apps/desktop/resources/voice/jarbas.onnx` (sha256 `{r['final_sha256']}`), treinado só com amostras sintéticas",
        "(Piper: pt_BR faber, pt_BR edresson, pt_PT tugão; eSpeak NG com ~80 variantes de voz; nenhuma gravação do usuário).",
        "",
        "Medido por `evaluate.py` exatamente como o app roda (streaming desde o reset, duas detecções seguidas = 160 ms,",
        "2 s de refratário) sobre o conjunto de teste do `generate.py`. O que é e o que não é inédito nele:",
        "- inédito: os **valores** de síntese (velocidades 0.85/1.05/1.22, ruído de fonema 0.5/0.8, noise_w 0.75, tons de",
        "  ±0.5/±1.5/±2.5 semitons — intermediários aos da grade de treino), 3 das 10 frases positivas (“oi Jarbas”,",
        "  “e aí, Jarbas?”, “Jarbas…”), os 3 comandos depois de “Jarbas”, as ~60 frases negativas, 8 palavras parecidas",
        "  (“já bastava”, “Jabaquara”, “carbonara”…) e a semente dos ruídos;",
        "- **não** inédito: as **mesmas 3 vozes do Piper** do treino; 7 das 10 frases positivas são as do treino; e o fluxo",
        "  negativo inclui todas as palavras parecidas do treino (ressintetizadas com os valores de teste).",
        "  Ou seja: mede a generalização para novas configurações das vozes conhecidas, não para um locutor novo (para isso,",
        "  veja a seção “Voz nunca vista”).",
        "",
        f"- Positivos: {r['positives']} clipes (“Jarbas”, “ei Jarbas”, “oi Jarbas”, “e aí, Jarbas?”, “Jarbas, <comando>”…; limpos, com ruído, e com distância).",
        f"- Fluxo negativo contínuo: {r['hours']:.2f} h — fala {parts['speech'] / 60:.0f} min (frases PT-BR/PT-PT e palavras parecidas: jacaré, jarro,",
        f"  barbas, já basta, Jarvis, Jabaquara…), ruído {parts['noise'] / 60:.0f} min (branco, rosa, marrom, ventilador, teclado, música, zumbido),",
        f"  vozerio {parts['babble'] / 60:.0f} min, silêncio digital {parts['silence'] / 60:.0f} min.",
        "",
        "| limiar | detecção | falsos disparos/hora |",
        "|---|---|---|",
        *[f"| {t:.3f} | {rec * 100:.1f} % | {f:.2f} |" for t, rec, f in r["table"]],
        "",
        f"**Limiar escolhido: {r['threshold']:.3f}** — detecção {r['recall'] * 100:.1f} %, {r['fph']:.2f} falsos disparos/hora "
        + ("(dentro das metas: ≥ 90 %, ≤ 1/h)." if r["meets"] else "(FORA das metas: veja o README, seção “Se as metas não forem atingidas”)."),
        "Regra da escolha (em ordem, na grade 0.300–0.950, passo 0.025): (1) o menor limiar com detecção ≥ 90 % e",
        "≤ 0,5 falso/h (metade da meta, como margem); (2) senão, o menor com detecção ≥ 90 % e ≤ 1 falso/h; (3) senão,",
        "entre os limiares com ≤ 1 falso/h, o de **maior detecção** (empate: o menor limiar); (4) senão, o maior limiar.",
        f"Aqui valeu a regra ({1 if r['fph'] <= MAX_FPH / 2 and r['meets'] else 2 if r['meets'] else 3 if r['fph'] <= MAX_FPH else 4}).",
        "",
        "Detecção no limiar escolhido, por grupo:",
        "",
        "| grupo | clipes | detecção |",
        "|---|---|---|",
        *[f"| {k} | {n} | {rec * 100:.1f} % |" for k, (n, rec) in r["breakdown"].items()],
        "",
        f"Disparos antes da palavra (no trecho de entrada dos clipes positivos): {r['early']}.",
        "",
        "Falsos disparos no fluxo negativo, no limiar escolhido:",
        "",
        *([f"- {w}" for w in r["false_triggers"]] or ["- nenhum"]),
        "",
    ]
    if lovo:
        lines += [
            "## Voz nunca vista (deixa-uma-voz-de-fora)",
            "",
            "Mesmo procedimento, com um modelo treinado **sem** uma das três vozes do Piper (um membro só, não o conjunto",
            "de 4) e testado só nos positivos dela (o fluxo negativo é o mesmo, com as três vozes). Mede a generalização",
            "para um locutor novo — o caso real do usuário. Ressalva: só os clipes rotulados com a voz excluída saem do",
            "treino; os clipes de vozerio (falas sobrepostas sorteadas de todas as vozes) e os de eSpeak continuam, então a",
            "voz excluída ainda aparece um pouco nos negativos de vozerio.",
            "",
            "| voz fora do treino | detecção no limiar final | falsos/h | detecção a 0.70 | falsos/h | detecção a 0.50 | falsos/h |",
            "|---|---|---|---|---|---|---|",
        ]
        for f in lovo:
            x = json.loads(f.read_text(encoding="utf-8"))
            at = lambda th: next(((rec, fp) for t, rec, fp in x["table"] if abs(t - th) < 1e-6), (float("nan"), float("nan")))
            cells = " | ".join(f"{rec * 100:.1f} % | {fp:.2f}" for rec, fp in (at(r["threshold"]), at(0.7), at(0.5)))
            lines.append(f"| {x['voice']} | {cells} |")
        lines += [
            "",
            "Leitura: com só três vozes de TTS, uma voz nova é detectada bem menos (PT-BR: ~40–45 % no limiar final, ~75 %",
            "a 0.50 com ~10 falsos/h); o sotaque europeu nunca visto quase não é detectado. Espere o mesmo com a voz real:",
            "grave 20–30 clipes (`record.py`) e retreine antes de confiar na palavra; as palmas continuam como alternativa.",
            "",
        ]
    lines += [
        "## Limites desta medição",
        "",
        "- Tudo é sintético: três vozes de TTS, ruídos gerados. A voz real do usuário, o microfone e a sala não estão aqui;",
        "  a medição real (escritório, 1 h de uso normal) é o passo manual do Plano 3B, Task 15. Gravar 20–30 clipes",
        "  (`record.py`) e retreinar com `--user-dir` é o caminho previsto se a detecção real ficar baixa.",
        "- **Otimista:** o limiar foi escolhido olhando para este mesmo conjunto de teste em que os números são",
        "  reportados (não há um conjunto separado só para escolher o limiar); os números no limiar escolhido tendem a",
        "  ser melhores do que num conjunto novo.",
        f"- O limiar escolhido ({r['threshold']:.3f}) "
        + ("é o **teto da grade** de limiares testados (0.300–0.950): acima dele nada foi medido." if r["threshold"] >= THRESHOLDS[-1] - 1e-9 else "fica dentro da grade de limiares testados (0.300–0.950)."),
        f"- Falsos disparos por hora vêm de poucos eventos: {len(r['false_triggers'])} em {r['hours']:.2f} h "
        f"→ {r['fph']:.2f}/h. Com tão poucos eventos a estimativa é ruidosa (1 evento a mais ou a menos muda {1 / r['hours']:.2f}/h).",
        "- Os números acima são do Python (`onnxruntime`); `verify.py` imprime os escores dos WAVs de `fixtures/` para",
        "  conferir a cópia TypeScript do pipeline (Task 7/13) contra estes.",
    ]
    dest.write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")
    print("\n".join(lines))


if __name__ == "__main__":
    main()
