"""Texts for the factory data set: wake-word phrasings, hard negatives (Portuguese near-words) and everyday sentences,
split by a hash of the sentence so that the test sentences never appear in training. "Jarvis" is deliberately in
neither list (the owner decided it is neither a wake word nor a hard negative)."""
from __future__ import annotations

import hashlib
import itertools
import pathlib
import re

from common import ROOT
from generate import COMMANDS, PREFIXES, SENTENCES, SENTENCES_TEST

# wake word: every phrasing is a positive
POSITIVE_WORDS = ["Jarbas", "Jarbas.", "Jarbas!", "Jarbas?", "Jarbas,", "ei Jarbas", "Ei, Jarbas!", "ô Jarbas", "oi Jarbas", "e aí, Jarbas?", "Jarbas…", "JARBAS", "hey Jarbas"]
CORE_WORDS = ["Jarbas", "Jarbas.", "Jarbas!", "Jarbas,", "ei Jarbas", "Ei, Jarbas!", "ô Jarbas", "oi Jarbas"]
COMMANDS_ALL = COMMANDS + ["qual é o status do build", "abre o Codex no infra", "pergunta ao Hermes", "abre o navegador", "me diz as horas", "toca uma música", "cria uma tarefa nova", "o que eu tenho hoje"]

# hard negatives: Portuguese words that sound like the wake word (no "Jarvis")
NEAR_WORDS = [
    "jamais", "jarras", "jarros", "javas", "jabás", "jantas", "juras", "barcas", "garças", "Jair", "Marcas",
    "jacaré", "jarro", "barbas", "jarra", "barba", "garras", "farpas", "Jaques", "Jardim", "Carlos", "garbo", "Jardel",
    "harpas", "marcas", "já basta", "já vai", "jargão", "Barbosa", "carpas", "sarnas", "chá mate",
    "garçom", "tarja", "carga", "Bárbara", "lavas", "larvas", "caravana", "jabuti", "garfos",
    "jaz", "já bastou", "Marta", "parvas", "jaspe", "jarrinha", "cabras", "Jabá", "barras", "jarda", "Jairo", "Jaime",
    "já passa", "Jabaquara", "carbonara", "garrafas", "barcaça", "Gaspar", "Cássio", "jasmim", "Javier", "Jafar",
]
# a few of those only for the test side (never trained)
NEAR_TEST = ["Jabaquara", "carbonara", "garrafas", "barcaça", "Gaspar", "jasmim", "Javier", "Jafar", "Jairo", "Jaime", "já passa", "jarrinha"]
NEAR_TRAIN = [w for w in NEAR_WORDS if w not in NEAR_TEST]

_SUBJ = [
    "o João", "a Maria", "a gente", "eu", "você", "o pessoal", "meu pai", "minha irmã", "o cliente", "o professor", "ele",
    "ela", "nós", "o time", "o chefe", "a vizinha", "o motorista", "meu amigo", "a Ana", "o Pedro", "a minha mãe",
    "os meninos", "o gerente", "a médica", "o técnico", "a Carla", "o Rafael", "a equipe", "o entregador", "meu primo",
]
_PRED = [
    "vai viajar amanhã de manhã", "está esperando no portão", "comprou um carro novo", "não entendeu a pergunta",
    "chegou atrasado de novo", "precisa de ajuda com a lição", "perdeu o celular no ônibus", "quer tomar um café depois da aula",
    "disse que volta mais tarde", "esqueceu de pagar a conta", "está assistindo ao jogo na sala", "viu um filme muito bom",
    "foi ao mercado comprar frutas", "ainda não terminou o relatório", "trouxe bolo para a reunião", "mudou de casa no mês passado",
    "vai pintar a parede de azul", "acha que vai chover hoje", "encontrou a chave debaixo do sofá", "gosta de caminhar na praia",
    "pediu uma pizza grande", "ligou para o banco ontem", "ficou doente no fim de semana", "está estudando para a prova",
    "respondeu o e-mail rapidinho", "marcou uma consulta para sexta", "levou o cachorro para passear", "não quer sair de casa hoje",
    "tem uma reunião às três horas", "abriu a janela por causa do calor", "cozinhou feijão com arroz", "perdeu o trem das oito",
    "falou sobre o novo projeto", "vai trocar de emprego em breve", "trabalha de casa às quartas", "esqueceu o guarda-chuva no carro",
    "adora ouvir música enquanto trabalha", "está procurando um apartamento maior", "contou uma história engraçada", "pediu desculpas pelo atraso",
    "resolveu o problema sozinho", "vai buscar as crianças na escola", "limpou a cozinha inteira", "comeu tudo antes do almoço",
    "fez uma pergunta difícil", "preparou o jantar para todo mundo", "perdeu a paciência com o trânsito", "mandou uma mensagem de voz comprida",
    "quase caiu da escada", "foi dormir tarde ontem",
]
_TAIL = ["", "", "", " e depois ficou quieto", " mas ninguém ouviu", " porque estava com pressa", " como sempre", " e não disse mais nada", " lá em casa"]


def _split_of(text: str) -> str:
    v = int(hashlib.sha256(("sent|" + text).encode()).hexdigest(), 16) % 100
    return "test" if v < 12 else "val" if v < 20 else "train"


def _docs_sentences() -> list[str]:
    stop = (" que ", " de ", " do ", " da ", " não ", " para ", " com ", " uma ", " os ", " as ", " é ")
    out: set[str] = set()
    for f in sorted((ROOT / "docs").rglob("*.md")):
        txt = f.read_text(encoding="utf-8", errors="ignore")
        txt = re.sub(r"```.*?```", " ", txt, flags=re.S)
        txt = re.sub(r"`[^`]*`", " ", txt)
        txt = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", txt)
        txt = re.sub(r"[*_#>|]+", " ", txt)
        for part in re.split(r"(?<=[.!?;:])\s+|\n+", txt):
            s = " ".join(part.split()).strip("-—:; ")
            if 5 <= len(s.split()) <= 16 and re.fullmatch(r"[A-Za-zÀ-ÿ ,.!?]+", s) and sum(w in f" {s.lower()} " for w in stop) >= 2:
                if not re.search(r"jarb|jarv", s, re.I):
                    out.add(s)
    return sorted(out)


def _pool() -> dict[str, list[str]]:
    sents = [f"{s} {p}{t}".strip() for s, p, t in itertools.product(_SUBJ, _PRED, _TAIL[:3])]
    base = [s for s in SENTENCES + SENTENCES_TEST if not re.search(r"jarv|jarb", s, re.I)]
    allsent = sorted(set(base + sents + _docs_sentences()))
    pools: dict[str, list[str]] = {"train": [], "val": [], "test": []}
    for s in allsent:
        pools[_split_of(s)].append(s)
    # the hand-written test-only list always lands in the test pool
    for s in SENTENCES_TEST:
        if not re.search(r"jarv|jarb", s, re.I):
            if s in pools["train"]:
                pools["train"].remove(s)
            if s in pools["val"]:
                pools["val"].remove(s)
            if s not in pools["test"]:
                pools["test"].append(s)
    return pools


PT_SENTENCES = _pool()

EN_SENTENCES = [
    "please open the terminal", "what time is it", "the meeting starts at two", "the dog is barking again", "I forgot my umbrella",
    "can you turn the music down", "the build finished without errors", "let me think about it", "we should talk tomorrow",
    "the server is down again", "I am going to make some coffee", "he said he would be late", "that sounds like a good idea",
    "she bought a new car last week", "the weather is nice today", "open the window please", "where did I leave my keys",
    "the printer is out of paper", "this is taking too long", "see you on friday", "thank you very much for your help",
    "I will call you back in a minute", "the train leaves at eight", "we need more time to finish", "turn off the lights",
    "the kids are asleep", "my phone is almost dead", "that is not what I meant", "good morning everybody", "it is getting late",
]
ES_SENTENCES = [
    "abre la terminal por favor", "qué hora es", "la reunión empieza a las dos", "el perro está ladrando otra vez",
    "me olvidé el paraguas", "puedes bajar la música", "el servidor se cayó de nuevo", "voy a preparar un café",
    "dijo que llegaría tarde", "me parece una buena idea", "ella compró un coche nuevo", "hoy hace muy buen tiempo",
    "abre la ventana por favor", "dónde dejé las llaves", "la impresora no tiene papel", "esto está tardando mucho",
    "nos vemos el viernes", "muchas gracias por tu ayuda", "te llamo en un minuto", "el tren sale a las ocho",
    "necesitamos más tiempo", "apaga las luces", "los niños duermen", "mi teléfono casi no tiene batería",
    "buenos días a todos", "ya es tarde", "eso no es lo que quise decir", "vamos a comer", "mañana hablamos", "qué calor hace",
]
EN_ES_NEAR = ["jar", "harbor", "Barbara", "Marcus", "car park", "large bus", "jabón", "Marcos", "barcos", "Garcia"]
