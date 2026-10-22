import inspect
import re
import unicodedata
from collections import namedtuple
from functools import lru_cache
from threading import Lock

# pymorphy2, used by Natasha, still imports the API removed in Python 3.11.
if not hasattr(inspect, "getargspec"):
    ArgSpec = namedtuple("ArgSpec", "args varargs keywords defaults")

    def getargspec(function):
        spec = inspect.getfullargspec(function)
        return ArgSpec(spec.args, spec.varargs, spec.varkw, spec.defaults)

    inspect.getargspec = getargspec

from natasha import MorphVocab, NamesExtractor  # noqa: E402

MAX_NAME_LENGTH = 120
MAX_NAME_WORDS = 4
NON_NAME_WORDS = {
    "болен",
    "болеет",
    "больна",
    "выздоровление",
    "за",
    "здравие",
    "здравии",
    "и",
    "исцеление",
    "молитесь",
    "молитва",
    "об",
    "пожалуйста",
    "помолитесь",
    "помолиться",
    "про",
    "упокоение",
    "упокоении",
}
SEPARATORS = {"-", "'", "’"}

_extractor = NamesExtractor(MorphVocab())
_extractor_lock = Lock()


def normalize_name(value):
    if not isinstance(value, str):
        return ""
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", value).strip())


def _valid_shape(value):
    if not value or len(value) > MAX_NAME_LENGTH:
        return False
    words = value.split(" ")
    if len(words) > MAX_NAME_WORDS or any(word.casefold() in NON_NAME_WORDS for word in words):
        return False
    for word in words:
        if not word or word[0] in SEPARATORS or word[-1] in SEPARATORS:
            return False
        previous_separator = False
        for character in word:
            separator = character in SEPARATORS
            if not separator and not unicodedata.category(character).startswith("L"):
                return False
            if separator and previous_separator:
                return False
            previous_separator = separator
    return True


@lru_cache(maxsize=20_000)
def _recognized_as_full_name(value):
    candidate = value.replace("-", "").replace("'", "").replace("’", "").title()
    with _extractor_lock:
        match = _extractor.find(candidate)
    if match is None or match.start != 0 or match.stop != len(candidate):
        return False
    fact = match.fact
    first = getattr(fact, "first", None)
    last = getattr(fact, "last", None)
    if not (first or last):
        return False
    # NamesExtractor deliberately accepts any capitalized token as a possible
    # surname. For a single plain word that turns common nouns such as «Стол»,
    # «Хлеб» and «Чай» into false positives. Require Natasha to recognize a
    # given name in that ambiguous case. Hyphenated/apostrophized names retain
    # surname-only support (for example, Д'Артаньян).
    if " " not in value and not any(separator in value for separator in SEPARATORS):
        return bool(first)
    return True


def validate_name(value):
    normalized = normalize_name(value)
    if not _valid_shape(normalized):
        return {
            "valid": False,
            "normalized": normalized,
            "reason": "Допустимы только части одного имени, разделённые пробелом, дефисом или апострофом",
        }
    if not _recognized_as_full_name(normalized):
        return {
            "valid": False,
            "normalized": normalized,
            "reason": "Текст не распознан как имя человека",
        }
    return {"valid": True, "normalized": normalized, "reason": None}
