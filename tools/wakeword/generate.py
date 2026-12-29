"""Synthetic clips for the "Jarbas" classifier.

Piper voices x speed x phoneme noise x pitch, mixed with synthetic noise and "distance" (low-pass + reverb), in three
disjoint pools:
  - train/val: the training grid (LENGTHS x NOISE_SCALES x NOISE_WS), training sentences and confusable words, plus
    eSpeak NG voices (random variant, rate, pitch, range) for speaker diversity, babble, noise and silence;
  - test: held-out synthesis settings (speeds, phoneme noise and pitch shifts never used in training), unseen phrasings
    of the wake word, unseen sentences and a few unseen confusables, assembled into data/test/: one clip per positive
    and a continuous >= 1 h negative stream (speech, confusables, noise, babble, silence);
  - fixtures: a handful of held-out WAVs (test settings) for verify.py and the app's tests (tools/wakeword/fixtures).
Optional: --user-dir with the user's own 16 kHz recordings of "Jarbas" (record.py), augmented into train/val.
Writes data/clips.npz and data/manifest.jsonl (row i = clip i: label, split, kind, voice, start/end of the wake word
in seconds), data/test/negative-stream.wav and the fixtures.

Resumable (the synthesis is ~15 min on CPU and does not depend on the recordings):
  - the synthetic part (train/val and test pools, the stream) is kept in .cache/synthetic/ and reused while
    generate.py, common.py and fetch.py (the pins) are byte-identical; only the user's clips (their own seeded RNG,
    appended after the synthetic rows) are rebuilt — seconds;
  - data/clips.npz carries the hash of its inputs (the synthetic key + every recording's name and SHA-256) and of
    the manifest and stream it was written with; when all match, generate.py does nothing.
  --no-cache rebuilds the synthetic part. .cache/ never holds anything derived from a recording."""
from __future__ import annotations

import argparse
import hashlib
import itertools
import json
import pathlib
import shutil
import subprocess
import tempfile

import numpy as np
from scipy.signal import butter, lfilter, resample, resample_poly

from common import CACHE, DATA, FIXTURES, HERE, SR, load_16k, save_16k, sha256, to_pcm16

SYNTH = CACHE / "synthetic"

POSITIVE = ["Jarbas", "Jarbas!", "Jarbas?", "Jarbas.", "ei Jarbas", "ei, Jarbas!", "ô Jarbas"]
POSITIVE_TEST = POSITIVE + ["oi Jarbas", "e aí, Jarbas?", "Jarbas…"]
COMMANDS = [
    "abre o terminal", "roda os testes", "que horas são", "abre uma sessão do Claude", "mostra as tarefas",
    "faz o commit", "para tudo", "lê o último log",
]
COMMANDS_TEST = ["qual é o status do build", "abre o Codex no infra", "pergunta ao Hermes"]
# short words said right before the name (training only; "oi" stays unseen, it is one of the test phrasings)
PREFIXES = ["olá", "alô", "fala", "escuta", "ok", "então", "bom dia", "opa", "por favor", "ah", "hum", "e então", "boa noite", "vem cá"]
CONFUSABLE = [
    "jacaré", "jarro", "barbas", "jarra", "barba", "garras", "farpas", "Jaques", "Jardim", "Carlos", "garbo", "Jardel",
    "harpas", "marcas", "já basta", "já vai", "Jarvis", "jargão", "Barbosa", "carpas", "sarnas", "Jair", "chá mate",
    "garçom", "Marcas", "tarja", "carga", "Bárbara", "lavas", "larvas", "caravana", "jabuti", "garfos",
]
CONFUSABLE_TEST = ["Jabaquara", "já bastava", "carbonara", "barcas", "jarrinha", "garrafas", "parvas", "já passa"]
SENTENCES = [
    "abre uma sessão do Claude no infra", "quais tarefas estão abertas", "roda os testes do projeto", "faz o commit agora",
    "faz o merge da branch", "abre o pull request", "que horas são", "obrigado pela ajuda", "pode parar", "confirmo três",
    "recuso dois", "o que você lembra", "desliga o terminal", "liga a música", "estou indo almoçar",
    "a reunião começa às duas", "o cachorro está latindo", "vamos ver o jogo hoje", "a barba está grande",
    "comprei um jarro novo", "o jacaré estava no rio", "as garras do gato", "o jardim está bonito", "Carlos chegou cedo",
    "fala comigo depois", "isso aqui está quebrado", "precisa revisar o código", "o servidor caiu de novo",
    "abre o navegador", "mostra os logs", "qual é o status", "abre o Codex", "pergunta ao Hermes", "o build passou",
    "deu erro no deploy", "a internet está lenta", "vou tomar um café", "bom dia", "boa noite", "até amanhã",
    "você viu a mensagem que eu mandei", "já basta de reunião por hoje", "a Bárbara ligou duas vezes",
    "o Jardel vai trazer as cadeiras", "coloca a jarra na geladeira", "as barbas do Papai Noel", "o Jarvis do filme",
    "a gente precisa conversar sobre o orçamento", "manda o relatório pro cliente", "o trânsito está horrível hoje",
    "esqueci a senha do wifi", "amanhã vai chover o dia inteiro", "o almoço está pronto", "liga pra minha mãe",
    "a impressora travou de novo", "tem café na garrafa", "quantos commits faltam", "o teste de integração falhou",
    "atualiza as dependências", "fecha essa janela", "aumenta o volume", "diminui o brilho da tela",
    "vamos marcar para sexta", "o projeto está atrasado", "eu acho que é um bug", "olha que interessante",
    "não sei onde deixei a chave", "o gato subiu no armário", "a criança está dormindo", "fala mais baixo",
    "isso não faz sentido", "a gente resolve depois", "pode repetir por favor", "cancela isso", "chega por hoje",
    "silêncio", "repete a última resposta", "abre o arquivo de configuração", "procura no histórico",
    "o Carlos e a Bárbara foram ao mercado", "o garçom trouxe a conta", "a caravana passou pela cidade",
    "o barbeiro fechou mais cedo", "tem larvas na planta", "a carga chegou atrasada", "marca na agenda",
    "eu jantei tarde ontem", "vou dormir cedo hoje", "o jogo terminou empatado", "a bateria está acabando",
    "carrega o celular", "o ônibus atrasou", "estou com fome", "que calor está fazendo", "abre a janela",
    "o vizinho está em obra", "a máquina de lavar terminou", "o pão está quentinho", "a conta de luz veio alta",
    "está tudo certo", "pode seguir", "espera um pouco", "deixa eu pensar", "não, obrigado", "sim, pode ser",
]
SENTENCES_TEST = [
    "vamos revisar a pull request do daemon", "o deploy de produção terminou", "a fila de tarefas está vazia",
    "agenda uma reunião com o time", "o banco de dados está lento", "me lembra de ligar para o contador",
    "o computador reiniciou sozinho", "abre o editor de texto", "qual foi o último erro", "pausa a música",
    "o jardineiro vem na quarta", "a jarra quebrou no chão", "a barbearia abre às nove", "o Jarvis é da Marvel",
    "isso já basta para hoje", "o Carlos está de férias", "a Bárbara mandou um áudio", "o cachorro fugiu de novo",
    "vou ao mercado comprar pão", "a reunião foi cancelada", "o relatório ficou ótimo", "o servidor voltou",
    "preciso de um café forte", "a chuva parou", "o sol saiu agora", "manda um abraço pra ela", "chegou encomenda",
    "a impressora está sem papel", "o carregador sumiu", "o filme começa às oito", "a pizza chegou fria",
    "o elevador está quebrado", "não esquece o guarda-chuva", "o time ganhou ontem", "o jogo foi adiado",
    "quanto custa esse teclado", "o monitor está piscando", "a rede caiu de novo", "quem deixou a porta aberta",
    "a vizinha trouxe bolo", "o motorista chegou", "a entrega atrasou", "o código compilou", "o lint reclamou",
    "o merge deu conflito", "o teste ficou verde", "a branch está desatualizada", "faz o rebase depois",
    "o usuário reclamou do login", "o token expirou", "o backup terminou", "o disco está quase cheio",
    "a memória está alta", "o processo travou", "mata esse processo", "lista os arquivos", "abre a pasta de downloads",
    "fecha o navegador", "toca uma música calma", "boa tarde a todos",
]
VOICES = ["pt_BR-faber-medium", "pt_BR-edresson-low", "pt_PT-tugao-medium"]
# training grid
LENGTHS = [0.75, 0.8, 0.9, 0.95, 1.0, 1.1, 1.15, 1.3, 1.4]
NOISE_SCALES = [0.3, 0.4, 0.667, 0.9, 1.0]
NOISE_WS = [0.5, 0.6, 0.9, 1.0]
NEG_NOISE_W = 0.8
PITCHES = [0, -4, -3, -2, -1, 1, 2, 3, 4]
# eSpeak NG (the DLL and data inside the pinned Piper archive): many robotic but very different voices, training only,
# for speaker diversity. Variants that are not speech-like (robots, croak, whisper, klatt builds missing here) are out.
ESPEAK_LANGS = ["pt-br", "pt"]
ESPEAK_SKIP = {"Demonic", "croak", "UniRobot", "anikaRobot", "whisper", "whisperf", "Tweaky", "lang", "Mr serious"}
ESPEAK_POS_CONFIGS = 420
ESPEAK_NEG_CONFIGS = 40
# held-out test grid (no value shared with the training grid)
LENGTHS_TEST = [0.85, 1.05, 1.22]
NOISE_SCALES_TEST = [0.5, 0.8]
NOISE_W_TEST = 0.75
PITCHES_TEST = [-0.5, 0.5, -1.5, 1.5, -2.5, 2.5]
NOISES = ["white", "pink", "brown", "fan", "keyboard", "music", "hum"]
TEST_STREAM_S = 3900.0

rng = np.random.default_rng(7)


def check_engines() -> None:
    """Refuses to run unless the Piper archive and every voice match their pins (fetch.py) and every extracted file
    (piper.exe, the DLLs, espeak-ng-data) matches its entry in that archive (CRC-32)."""
    import zipfile
    import zlib

    from fetch import FILES, PIPER

    engines = CACHE / "engines"
    archive = engines / "piper_windows_amd64.zip"
    if not archive.exists() or sha256(archive) != PIPER[1]:
        raise SystemExit(f"{archive} missing or SHA-256 mismatch: run fetch.py")
    for name, _url, expected in FILES:
        path = engines / "voices" / name
        if not path.exists() or sha256(path) != expected:
            raise SystemExit(f"{path} missing or SHA-256 mismatch: run fetch.py")
    with zipfile.ZipFile(archive) as z:
        for info in z.infolist():
            if info.is_dir():
                continue
            path = engines / info.filename
            if not path.exists() or zlib.crc32(path.read_bytes()) != info.CRC:
                raise SystemExit(f"{path} differs from the pinned Piper archive: run fetch.py")


def piper_batch(texts: list[str], voice: str, length: float, noise: float, noise_w: float) -> list[np.ndarray]:
    piper = CACHE / "engines" / "piper" / "piper.exe"
    model = CACHE / "engines" / "voices" / f"{voice}.onnx"
    with tempfile.TemporaryDirectory() as tmp:
        lines = [json.dumps({"text": t, "output_file": str(pathlib.Path(tmp) / f"{i}.wav")}, ensure_ascii=False) for i, t in enumerate(texts)]
        subprocess.run(
            [str(piper), "--model", str(model), "--json-input", "--length_scale", str(length), "--noise_scale", str(noise), "--noise_w", str(noise_w), "--sentence_silence", "0"],
            input="\n".join(lines) + "\n", text=True, encoding="utf-8", check=True, capture_output=True, cwd=str(piper.parent),
        )
        return [load_16k(pathlib.Path(tmp) / f"{i}.wav") for i in range(len(texts))]


def piper_many(jobs: list[tuple[list[str], str, float, float, float]], workers: int = 4) -> list[list[np.ndarray]]:
    """piper_batch for many (texts, voice, length, noise, noise_w) jobs, 4 Piper processes at a time, results in order."""
    from concurrent.futures import ThreadPoolExecutor

    with ThreadPoolExecutor(workers) as ex:
        return list(ex.map(lambda j: piper_batch(*j), jobs))


class Espeak:
    """eSpeak NG through ctypes (synchronous mode), from the espeak-ng.dll + espeak-ng-data of the Piper archive."""

    def __init__(self) -> None:
        import ctypes
        import os

        home = CACHE / "engines" / "piper"
        os.add_dll_directory(str(home))
        self.lib = ctypes.CDLL(str(home / "espeak-ng.dll"))
        self.rate = self.lib.espeak_Initialize(2, 0, str(home / "espeak-ng-data").encode(), 0)  # AUDIO_OUTPUT_SYNCHRONOUS
        if self.rate <= 0:
            raise SystemExit("espeak-ng failed to initialise")
        callback = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.POINTER(ctypes.c_short), ctypes.c_int, ctypes.c_void_p)
        self.buf: list[np.ndarray] = []

        def on_audio(wav, n, _events):
            if n > 0:
                self.buf.append(np.ctypeslib.as_array(wav, shape=(n,)).copy())
            return 0

        self._cb = callback(on_audio)  # keep a reference: the DLL calls it
        self.lib.espeak_SetSynthCallback(self._cb)
        self.lib.espeak_Synth.argtypes = [ctypes.c_char_p, ctypes.c_size_t, ctypes.c_uint, ctypes.c_int, ctypes.c_uint, ctypes.c_uint, ctypes.c_void_p, ctypes.c_void_p]
        variants = sorted(p.name for p in (home / "espeak-ng-data" / "voices" / "!v").iterdir())
        self.variants = [v for v in variants if v not in ESPEAK_SKIP and not v.startswith(("klatt", "robosoft"))]

    def say(self, text: str, voice: str, rate: int, pitch_: int, range_: int) -> np.ndarray:
        if self.lib.espeak_SetVoiceByName(voice.encode()) != 0:
            raise SystemExit(f"espeak voice {voice} not found")
        self.lib.espeak_SetParameter(1, rate, 0)  # espeakRATE (words per minute)
        self.lib.espeak_SetParameter(3, pitch_, 0)  # espeakPITCH 0-100
        self.lib.espeak_SetParameter(4, range_, 0)  # espeakRANGE 0-100
        self.buf = []
        data = text.encode("utf-8")
        self.lib.espeak_Synth(data, len(data) + 1, 0, 0, 0, 1, None, None)  # espeakCHARS_UTF8
        audio = np.concatenate(self.buf).astype(np.float32) / 32768 if self.buf else np.zeros(1, np.float32)
        return resample_poly(audio, 320, 441).astype(np.float32) if self.rate == 22_050 else audio

    def random_voice(self, r: np.random.Generator) -> tuple[str, int, int, int]:
        lang = ESPEAK_LANGS[int(r.random() < 0.3)]
        return f"{lang}+{self.variants[int(r.integers(len(self.variants)))]}", int(r.integers(110, 230)), int(r.integers(15, 85)), int(r.integers(20, 95))


def trim(x: np.ndarray) -> np.ndarray:
    frame = 160
    n = len(x) // frame
    if n == 0:
        return x
    rms = np.sqrt(np.mean(x[: n * frame].reshape(n, frame) ** 2, axis=1))
    active = np.where(rms > rms.max() * 0.05)[0]
    return x[active[0] * frame : (active[-1] + 1) * frame] if len(active) else x


def noise(kind: str, n: int, r: np.random.Generator) -> np.ndarray:
    w = r.standard_normal(n).astype(np.float32)
    if kind == "white":
        y = w
    elif kind == "pink":
        b, a = [0.049922035, -0.095993537, 0.050612699, -0.004408786], [1, -2.494956002, 2.017265875, -0.522189400]
        y = lfilter(b, a, w)
    elif kind == "brown":
        y = np.cumsum(w)
        y -= np.convolve(y, np.ones(400) / 400, mode="same")
    elif kind == "fan":
        b, a = butter(2, r.uniform(250, 600) / (SR / 2))
        y = lfilter(b, a, np.cumsum(w)) + 0.3 * np.sin(2 * np.pi * r.uniform(90, 140) * np.arange(n) / SR)
        y -= y.mean()
    elif kind == "keyboard":
        y = np.zeros(n, np.float32)
        for t in r.integers(0, max(1, n - 400), size=max(1, int(n / SR * r.uniform(3, 9)))):
            y[t : t + 400] += r.standard_normal(400) * np.exp(-np.arange(400) / r.uniform(30, 90))
    elif kind == "hum":
        t = np.arange(n) / SR
        f0 = r.choice([50.0, 60.0])
        y = sum(np.sin(2 * np.pi * f0 * k * t + r.uniform(0, 6.28)) / k for k in range(1, 6)) + 0.1 * w
    else:  # music: a few slowly changing chords
        t = np.arange(n) / SR
        y = np.zeros(n)
        seg = int(SR * r.uniform(0.6, 1.5))
        for s in range(0, n, seg):
            chord = r.choice([196, 220, 261.6, 293.7, 329.6, 392, 440, 523.3], size=3, replace=False)
            tt = t[s : s + seg]
            y[s : s + seg] = sum(np.sin(2 * np.pi * f * tt) + 0.3 * np.sin(4 * np.pi * f * tt) for f in chord) * (0.6 + 0.4 * np.sin(2 * np.pi * 0.5 * tt))
    y = np.asarray(y, dtype=np.float32)
    return y / (np.sqrt(np.mean(y**2)) + 1e-9)


def distance(x: np.ndarray, r: np.random.Generator) -> np.ndarray:
    b, a = butter(2, r.uniform(2500, 7500) / (SR / 2))
    y = lfilter(b, a, x)
    ir_len = int(SR * r.uniform(0.15, 0.5))
    ir = r.standard_normal(ir_len) * np.exp(-np.arange(ir_len) / (ir_len / 5))
    ir[0] = 1.0
    wet = np.convolve(y, ir / np.abs(ir).sum() * 4, mode="full")[: len(y)]
    mix = r.uniform(0.2, 0.45)
    return ((1 - mix) * y + mix * wet).astype(np.float32)


def pitch(x: np.ndarray, semitones: float) -> np.ndarray:
    if semitones == 0:
        return x.astype(np.float32)
    return resample(x, max(1, int(len(x) / (2 ** (semitones / 12))))).astype(np.float32)


def gain(x: np.ndarray, r: np.random.Generator) -> np.ndarray:
    """Speech level between about -38 and -12 dBFS RMS (quiet far talker to close loud talker)."""
    rms = np.sqrt(np.mean(x**2)) + 1e-9
    return (x / rms * 10 ** (r.uniform(-38, -12) / 20)).astype(np.float32)


def place(speech: np.ndarray, noisy: bool, r: np.random.Generator, speech_end: int | None = None) -> tuple[np.ndarray, float, float]:
    """Speech after 0.3-1.5 s of lead-in, then 0.8-1.5 s of tail (the app keeps listening after the word, and the score
    can peak up to ~0.5 s after its end). Returns the clip and the start/end of the wake word (speech_end: where the
    wake word ends inside `speech`, default its end)."""
    lead = int(SR * r.uniform(0.3, 1.5))
    tail = int(SR * r.uniform(0.8, 1.5))
    total = lead + len(speech) + tail
    out = np.zeros(total, np.float32)
    speech = gain(speech, r)
    out[lead : lead + len(speech)] = speech
    if noisy:
        snr = r.uniform(3, 30)
        level = np.sqrt(np.mean(speech**2)) / (10 ** (snr / 20))
        out += noise(r.choice(NOISES), total, r) * level
    out += r.standard_normal(total).astype(np.float32) * 10 ** (r.uniform(-80, -60) / 20)
    peak = np.abs(out).max()
    if peak > 0.98:
        out *= 0.98 / peak
    end = lead + (len(speech) if speech_end is None else speech_end)
    return out, lead / SR, end / SR


def split_of(key: str) -> str:
    return "val" if int(hashlib.sha256(key.encode()).hexdigest(), 16) % 100 < 10 else "train"


class Writer:
    """Clips in memory, one manifest row each (row i = clip i, numbered from `first`)."""

    def __init__(self, first: int = 0) -> None:
        self.n = first
        self.clips: list[np.ndarray] = []
        self.rows: list[dict] = []

    def emit(self, audio: np.ndarray, label: int, split: str, start: float, end: float, kind: str, voice: str) -> None:
        self.clips.append(to_pcm16(audio))
        self.rows.append({"index": self.n, "label": label, "split": split, "start": round(start, 4), "end": round(end, 4), "kind": kind, "voice": voice})
        self.n += 1


def write_rows(path: pathlib.Path, rows: list[dict]) -> None:
    with path.open("w", encoding="utf-8", newline="\n") as f:
        for row in rows:
            f.write(json.dumps(row) + "\n")


def save_pcm(path: pathlib.Path, pcm: np.ndarray, offsets: np.ndarray, **extra: str) -> None:
    """common.save_clips' layout (load_clips reads it), plus string fields; written to a temp name, then renamed."""
    tmp = path.with_name(path.stem + ".tmp.npz")
    np.savez(tmp, pcm=pcm, offsets=offsets.astype(np.int64), **{k: np.array(v) for k, v in extra.items()})
    tmp.replace(path)


def synthetic_key() -> str:
    """What the synthetic part depends on: this script, common.py and fetch.py (the engine and voice pins)."""
    h = hashlib.sha256()
    for name in ("generate.py", "common.py", "fetch.py"):
        h.update(name.encode() + b"\0" + (HERE / name).read_bytes())
    return h.hexdigest()


def inputs_key(user_dir: pathlib.Path | None) -> str:
    h = hashlib.sha256(synthetic_key().encode())
    for f in sorted(user_dir.glob("*.wav")) if user_dir else []:
        if f.is_file():
            h.update(f.name.encode() + b"\0" + sha256(f).encode())
    return h.hexdigest()


def up_to_date(key: str) -> bool:
    stream = DATA / "test" / "negative-stream.wav"
    try:
        with np.load(DATA / "clips.npz", allow_pickle=False) as z:  # closed: assemble() may delete it (Windows)
            inputs, manifest_sha, stream_sha = str(z["inputs"]), str(z["manifest_sha"]), str(z["stream_sha"])
        return (
            inputs == key
            and manifest_sha == sha256(DATA / "manifest.jsonl")
            and stream_sha == sha256(stream)
            and (DATA / "test" / "negative-stream.json").is_file()
        )
    except (OSError, KeyError, ValueError):
        return False


def build_synthetic(key: str) -> None:
    """The synthetic train/val and test pools into .cache/synthetic/ (a temp folder renamed at the end)."""
    tmp = SYNTH.with_name("synthetic.tmp")
    shutil.rmtree(tmp, ignore_errors=True)
    (tmp / "test").mkdir(parents=True)
    w = Writer()
    training(w)
    test_set(w, tmp / "test")
    write_rows(tmp / "manifest.jsonl", w.rows)
    save_pcm(tmp / "clips.npz", np.concatenate(w.clips), np.concatenate([[0], np.cumsum([len(c) for c in w.clips])]))
    (tmp / "key.txt").write_text(key + "\n", encoding="utf-8")
    shutil.rmtree(SYNTH, ignore_errors=True)
    tmp.rename(SYNTH)
    print(f"synthetic part: {w.n} clips in {SYNTH}")


def synthetic_ready(key: str) -> bool:
    try:
        return (SYNTH / "key.txt").read_text(encoding="utf-8").strip() == key and all(
            (SYNTH / p).is_file() for p in ("clips.npz", "manifest.jsonl", "test/negative-stream.wav", "test/negative-stream.json")
        )
    except OSError:
        return False


def assemble(user_dir: pathlib.Path | None, key: str) -> None:
    """data/ = the synthetic part + the user's clips appended (rows after the synthetic ones)."""
    rows = [json.loads(line) for line in (SYNTH / "manifest.jsonl").open(encoding="utf-8")]
    w = Writer(first=len(rows))
    user_clips(w, user_dir)
    (DATA / "clips.npz").unlink(missing_ok=True)  # carries the up-to-date key: gone until the new one is complete
    (DATA / "test").mkdir(parents=True, exist_ok=True)
    for name in ("negative-stream.wav", "negative-stream.json"):
        shutil.copyfile(SYNTH / "test" / name, DATA / "test" / name)
    write_rows(DATA / "manifest.jsonl", rows + w.rows)
    with np.load(SYNTH / "clips.npz", allow_pickle=False) as z:
        pcm, offsets = z["pcm"], z["offsets"]
    if w.clips:
        pcm = np.concatenate([pcm, *w.clips])
        offsets = np.concatenate([offsets, offsets[-1] + np.cumsum([len(c) for c in w.clips])])
    save_pcm(
        DATA / "clips.npz",
        pcm,
        offsets,
        inputs=key,
        manifest_sha=sha256(DATA / "manifest.jsonl"),
        stream_sha=sha256(DATA / "test" / "negative-stream.wav"),
    )
    print(f"{len(rows) + len(w.rows)} clips ({len(w.rows)} from the user's recordings)")


def training(w: Writer) -> None:
    r = rng
    grid = list(itertools.product(LENGTHS, NOISE_SCALES, NOISE_WS))
    combos = [(voice, *grid[i]) for voice in VOICES for i in r.choice(len(grid), size=40, replace=False)]
    extra = ["Jarbas"] + COMMANDS
    jobs = [
        (POSITIVE + extra + [SENTENCES[j % len(SENTENCES)], PREFIXES[j % len(PREFIXES)], PREFIXES[(j + 5) % len(PREFIXES)]], voice, length, ns, nw)
        for j, (voice, length, ns, nw) in enumerate(combos)
    ]
    for (voice, length, ns, nw), out in zip(combos, piper_many(jobs)):
        key = f"{voice}|{length}|{ns}|{nw}"
        split = split_of(key)
        for audio in out[: len(POSITIVE)]:
            base = trim(audio)
            for k, semis in enumerate(r.choice(PITCHES, size=5, replace=False)):
                v = pitch(base, float(semis))
                v = distance(v, r) if k % 2 else v
                clip, s, e = place(v, noisy=k > 0, r=r)
                w.emit(clip, 1, split, s, e, "synthetic", voice)
        # "Jarbas, <command>" and "<sentence>, Jarbas": the wake word followed or preceded by more speech
        rest = [trim(a) for a in out[len(POSITIVE) :]]
        jar, cmds, sentence, prefixes = rest[0], rest[1 : 1 + len(COMMANDS)], rest[1 + len(COMMANDS)], rest[2 + len(COMMANDS) :]
        for i in r.choice(len(cmds), size=2, replace=False):
            joined = np.concatenate([jar, np.zeros(int(SR * r.uniform(0.08, 0.35)), np.float32), cmds[int(i)]])
            v = pitch(joined, float(r.choice(PITCHES)))
            clip, s, e = place(v, noisy=True, r=r, speech_end=int(len(jar) * len(v) / len(joined)))
            w.emit(clip, 1, split, s, e, "followed", voice)
        for before, gap in [(sentence, (0.15, 0.5)), (prefixes[0], (0.0, 0.15)), (prefixes[1], (0.0, 0.15))]:
            v = pitch(np.concatenate([before, np.zeros(int(SR * r.uniform(*gap)), np.float32), jar]), float(r.choice(PITCHES)))
            clip, s, e = place(v, noisy=r.random() < 0.8, r=r)
            span = len(jar) * len(v) / (len(before) + len(jar) + 1e-9) / SR
            w.emit(clip, 1, split, e - span, e, "preceded", voice)
    pool: list[np.ndarray] = []
    texts = CONFUSABLE + SENTENCES
    neg_combos = list(itertools.product(VOICES, LENGTHS[::2], [NOISE_SCALES[1], NOISE_SCALES[3]]))
    neg_out = piper_many([(texts, voice, length, ns, NEG_NOISE_W) for voice, length, ns in neg_combos])
    for (voice, length, ns), out in zip(neg_combos, neg_out):
        key = f"{voice}|{length}|{ns}|neg"
        split = split_of(key)
        for i, (text, audio) in enumerate(zip(texts, out)):
            base = trim(audio)
            pool.append(base)
            reps = 3 if i < len(CONFUSABLE) else 1
            for k in range(reps):
                v = pitch(base, float(r.choice(PITCHES)))
                clip, _, _ = place(distance(v, r) if k % 2 else v, noisy=r.random() < 0.8, r=r)
                w.emit(clip, 0, split, 0.0, 0.0, "confusable" if i < len(CONFUSABLE) else "speech", voice)
    for i in range(400):  # babble: 3-6 overlapping training utterances
        n = int(SR * r.uniform(3, 6))
        seg = np.zeros(n, np.float32)
        for _ in range(int(r.integers(3, 7))):
            a = gain(pool[int(r.integers(len(pool)))], r)
            at = int(r.integers(0, max(1, n - len(a))))
            seg[at : at + len(a)] += a[: n - at]
        w.emit(seg * 0.5 + noise("pink", n, r) * 10 ** (-50 / 20), 0, split_of(f"babble|{i}"), 0.0, 0.0, "babble", "-")
    es = Espeak()
    for c in range(ESPEAK_POS_CONFIGS):
        voice, rate, pt, rg = es.random_voice(r)
        split = split_of(f"espeak|{c}")
        text = POSITIVE[c % len(POSITIVE)]
        base = trim(es.say(text, voice, rate, pt, rg))
        for k in range(3):
            v = distance(base, r) if k == 2 else base
            clip, s, e = place(v, noisy=k > 0, r=r)
            w.emit(clip, 1, split, s, e, "espeak", "espeak")
        if c % 3 == 0:  # "Jarbas, <command>"
            cmd = trim(es.say(COMMANDS[c % len(COMMANDS)], voice, rate, pt, rg))
            jar = trim(es.say("Jarbas", voice, rate, pt, rg))
            clip, s, e = place(np.concatenate([jar, np.zeros(int(SR * r.uniform(0.08, 0.35)), np.float32), cmd]), noisy=True, r=r, speech_end=len(jar))
            w.emit(clip, 1, split, s, e, "followed", "espeak")
        elif c % 3 == 1:  # "<prefix> Jarbas"
            jar = trim(es.say("Jarbas", voice, rate, pt, rg))
            before = trim(es.say(PREFIXES[c % len(PREFIXES)], voice, rate, pt, rg))
            clip, _, e = place(np.concatenate([before, np.zeros(int(SR * r.uniform(0.0, 0.2)), np.float32), jar]), noisy=True, r=r)
            w.emit(clip, 1, split, e - len(jar) / SR, e, "preceded", "espeak")
    texts = CONFUSABLE + SENTENCES
    for c in range(ESPEAK_NEG_CONFIGS):
        voice, rate, pt, rg = es.random_voice(r)
        split = split_of(f"espeak-neg|{c}")
        for i, text in enumerate(texts):
            if i >= len(CONFUSABLE) and r.random() < 0.5:
                continue
            clip, _, _ = place(trim(es.say(text, voice, rate, pt, rg)), noisy=r.random() < 0.8, r=r)
            w.emit(clip, 0, split, 0.0, 0.0, "confusable" if i < len(CONFUSABLE) else "speech", "espeak")
    for i in range(60):
        n = int(SR * r.uniform(2, 4))
        w.emit(np.zeros(n, np.float32), 0, split_of(f"silence|{i}"), 0.0, 0.0, "silence", "-")
    for i in range(1200):
        n = int(SR * r.uniform(2, 4))
        kind = r.choice(NOISES)
        w.emit(noise(kind, n, r) * 10 ** (r.uniform(-60, -15) / 20), 0, split_of(f"noise|{i}"), 0.0, 0.0, "noise", "-")


def user_clips(w: Writer, user_dir: pathlib.Path | None) -> None:
    """The user's recordings, 12 augmented clips each (own RNG: the same recordings give the same clips)."""
    r = np.random.default_rng(99)
    user = sorted(f for f in user_dir.glob("*.wav") if f.is_file()) if user_dir else []
    for f in user:
        base = trim(load_16k(f))
        split = split_of(f"user|{f.name}")
        for k in range(12):
            v = pitch(base, float(r.uniform(-1, 1))) if k else base
            clip, s, e = place(distance(v, r) if k % 3 == 2 else v, noisy=k > 0, r=r)
            w.emit(clip, 1, split, s, e, "user", "user")
    print(f"{len(user)} user recordings")


def test_pool() -> tuple[list[tuple[np.ndarray, str, str]], list[tuple[np.ndarray, str, str]]]:
    """Held-out speech: (audio, text, voice) for positives and negatives, in the test grid only."""
    pos, neg = [], []
    for voice, length, ns in itertools.product(VOICES, LENGTHS_TEST, NOISE_SCALES_TEST):
        texts = POSITIVE_TEST + COMMANDS_TEST + SENTENCES_TEST + CONFUSABLE + CONFUSABLE_TEST
        out = [trim(a) for a in piper_batch(texts, voice, length, ns, NOISE_W_TEST)]
        p = len(POSITIVE_TEST)
        c = len(COMMANDS_TEST)
        pos += [(a, t, voice) for a, t in zip(out[:p], texts[:p])]
        jarbas = out[0]
        for cmd, t in zip(out[p : p + c], texts[p : p + c]):
            pos.append((np.concatenate([jarbas, np.zeros(int(SR * 0.15), np.float32), cmd]), f"Jarbas|{t}|{len(jarbas)}", voice))
        neg += [(a, t, voice) for a, t in zip(out[p + c :], texts[p + c :])]
    return pos, neg


def test_set(w: Writer, dest: pathlib.Path) -> None:
    r = np.random.default_rng(1234)
    pos, neg = test_pool()
    for audio, text, voice in pos:
        end = int(text.split("|")[2]) if text.startswith("Jarbas|") else None
        for k in range(3):
            semis = float(r.choice(PITCHES_TEST))
            v = pitch(audio, semis)
            e = None if end is None else int(end * len(v) / len(audio))
            v2 = distance(v, r) if k == 2 else v
            clip, s, e2 = place(v2, noisy=k > 0, r=r, speech_end=e)
            w.emit(clip, 1, "test", s, e2, "followed" if end else "synthetic", voice)
    # one continuous negative stream: utterances with pauses over a drifting noise floor, plus noise-only, babble and
    # digital-silence stretches
    parts: list[np.ndarray] = []
    segments: list[dict] = []
    seconds = 0.0
    stats = {"speech": 0.0, "noise": 0.0, "babble": 0.0, "silence": 0.0}
    while seconds < TEST_STREAM_S:
        roll = r.random()
        label = ""
        if roll < 0.75:
            audio, text, voice = neg[int(r.integers(len(neg)))]
            v = pitch(audio, float(r.choice(PITCHES_TEST)))
            v = distance(v, r) if r.random() < 0.4 else v
            seg, _, _ = place(v, noisy=r.random() < 0.8, r=r)
            kind = "speech"
            label = f"{voice}: {text}"
        elif roll < 0.88:
            n = int(SR * r.uniform(3, 15))
            seg = noise(r.choice(NOISES), n, r) * 10 ** (r.uniform(-55, -18) / 20)
            kind = "noise"
        elif roll < 0.95:
            n = int(SR * r.uniform(4, 12))
            seg = np.zeros(n, np.float32)
            for _ in range(int(r.integers(3, 7))):
                a = gain(neg[int(r.integers(len(neg)))][0], r)
                at = int(r.integers(0, max(1, n - len(a))))
                seg[at : at + len(a)] += a[: n - at]
            seg = seg * 0.5 + noise("pink", n, r) * 10 ** (-50 / 20)
            kind = "babble"
        else:
            seg = np.zeros(int(SR * r.uniform(2, 8)), np.float32)
            kind = "silence"
        seg = np.clip(seg, -0.98, 0.98).astype(np.float32)
        segments.append({"at": round(seconds, 2), "kind": kind, "what": label})
        parts.append(seg)
        stats[kind] += len(seg) / SR
        seconds += len(seg) / SR
    stream = np.concatenate(parts)
    save_16k(dest / "negative-stream.wav", stream)
    meta = {"seconds": len(stream) / SR, "parts": {k: round(v, 1) for k, v in stats.items()}, "utterances": len(neg), "positives": len(pos) * 3}
    (dest / "negative-stream.json").write_text(json.dumps({**meta, "segments": segments}, ensure_ascii=False), encoding="utf-8")
    print("test stream:", meta)


def fixtures() -> None:
    """Held-out WAVs (test grid settings, never in training) for verify.py and the app's tests (Task 7/13)."""
    FIXTURES.mkdir(parents=True, exist_ok=True)
    specs = [
        ("jarbas-sample.wav", "Jarbas!", "pt_BR-faber-medium", 1.05, 0.5, 3.0, 1.9),
        ("ei-jarbas-sample.wav", "ei Jarbas", "pt_PT-tugao-medium", 0.85, 0.8, 3.0, 1.9),
        ("jarbas-edresson-sample.wav", "Jarbas?", "pt_BR-edresson-low", 1.22, 0.5, 3.0, 1.9),
        ("jacare-sample.wav", "jacaré", "pt_BR-faber-medium", 1.05, 0.5, 3.0, 1.9),
        ("barbas-sample.wav", "barbas", "pt_BR-faber-medium", 1.05, 0.5, 3.0, 1.9),
        ("phrase-sample.wav", "abre uma sessão do Claude no infra", "pt_BR-faber-medium", 1.05, 0.5, 4.0, 3.6),
    ]
    for name, text, voice, length, ns, total_s, end_s in specs:
        audio = trim(piper_batch([text], voice, length, ns, NOISE_W_TEST)[0])
        audio = (audio / (np.abs(audio).max() + 1e-9) * 0.5).astype(np.float32)
        out = np.zeros(int(total_s * SR), np.float32)
        end = int(end_s * SR)
        out[max(0, end - len(audio)) : end] = audio[-end:]
        save_16k(FIXTURES / name, out)
    print("fixtures in", FIXTURES)


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--user-dir", type=pathlib.Path, default=None, help="folder with your recordings (record.py), kept outside the repo")
    p.add_argument("--fixtures-only", action="store_true", help="only rewrite tools/wakeword/fixtures")
    p.add_argument("--no-fixtures", action="store_true", help="do not rewrite tools/wakeword/fixtures (run_pipeline.py: the reference WAVs stay as committed)")
    p.add_argument("--no-cache", action="store_true", help="rebuild the synthetic part even if .cache/synthetic matches")
    args = p.parse_args()
    if args.no_fixtures and args.fixtures_only:
        raise SystemExit("--no-fixtures and --fixtures-only cannot be combined")
    if args.user_dir and not args.user_dir.is_dir():
        raise SystemExit(f"--user-dir {args.user_dir} is not a folder")
    check_engines()
    DATA.mkdir(parents=True, exist_ok=True)
    if not args.fixtures_only:
        skey = synthetic_key()
        key = inputs_key(args.user_dir)
        if not args.no_cache and up_to_date(key):
            print("data/ is up to date with these inputs (synthetic part and recordings): nothing to generate")
        else:
            if args.no_cache or not synthetic_ready(skey):
                build_synthetic(skey)
            else:
                print(f"synthetic part reused from {SYNTH}")
            assemble(args.user_dir, key)
    if not args.no_fixtures:
        fixtures()


if __name__ == "__main__":
    main()
