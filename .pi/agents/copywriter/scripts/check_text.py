#!/usr/bin/env python3
"""Voice Gate for German customer-facing text (copywriter method, rules 1 to 21).

Usage:
    python3 -I ~/.pi/agent/agents/copywriter/scripts/check_text.py FILE [FILE ...]
    python3 -I ~/.pi/agent/agents/copywriter/scripts/check_text.py --stdin < text.txt

Prints one block per finding (`✗` = gate failure, `~` = advisory, read it) and a final
`CLEAN` or `FAILING: N` line. Exit 0 when clean, 1 when a hard rule fails, 2 on a usage or
read error. Headings are checked like body text; HTML comments (writer notes) and image
lines are not text and are skipped.

The pattern list is the single source for the method's Kontrolle step
(`~/.pi/agent/agents/copywriter/references/method.md`). Change a rule here, then adjust the Voice Gate table.
"""

from __future__ import annotations

import re
import sys
from collections.abc import Iterable
from pathlib import Path
from typing import TextIO

# (name, pattern, hard). hard=True fails the gate; hard=False is an advisory Befund finding.
CHECKS: list[tuple[str, str, bool]] = [
    ("R1 dash", r"[—–]|\S - ", True),
    ("R2 !", r"!", True),
    ("R3 quotes", r'["”]', True),
    (
        "R4 corporate Wir",
        r"\b([Uu]nser(e[mnrs]?)? (Team|Agentur|Kunden|Expert\w*|Leistung\w*|Angebot\w*)"
        r"|Wir (bieten|sind|helfen|unterstützen|entwickeln|erstellen|betreuen))\b",
        True,
    ),
    ("R4 wir: inclusive?", r"\b[Ww]ir\b|\bunser\w*\b", False),
    ("R5 Sie", r"\bIhre[rnms]?\b|\bIhnen\b", True),
    ("R9 filler", r"\b(eigentlich|quasi|irgendwie|relativ)\b", True),
    (
        "compress: filler",
        r"\b(wirklich|grundsätzlich|im Grunde|praktisch|letztendlich|tatsächlich|durchaus"
        r"|sozusagen|gewissermaßen|ziemlich|bestimmte\w*|gewisse\w*|diverse\w*)\b",
        False,
    ),
    (
        "compress: doublet",
        r"\b(voll und ganz|ganz und gar|einzig und allein|Art und Weise|Sinn und Zweck"
        r"|schlicht und einfach|klar und deutlich)\b",
        False,
    ),
    (
        "compress: phrase",
        r"\b(der Tatsache, dass|für den Fall, dass|in Bezug auf|hinsichtlich|bezüglich"
        r"|zum jetzigen Zeitpunkt|zur Verfügung stell\w*|in der Lage|in Erwägung"
        r"|im Rahmen (des|der|von)|Entscheidung treffen|vornehmen)\b",
        False,
    ),
    (
        "compress: negation",
        r"\bnicht (viele|selten|unwichtig|mehr als|später als|erlaub\w*|berücksichtig\w*)\b",
        False,
    ),
    (
        "vocab",
        r"\b(Zielgruppe|Funnel\w*|Conversion|Traffic|skalier\w+|Leads?\b|Kunde\w*|Patienten|Ads\b)\b",
        True,
    ),
    ("R18 aber: negative first?", r"\b([Aa]ber|[Aa]llerdings|[Jj]edoch|[Dd]och)\b", False),
    ("colloquial", r"\b(klappt|klappen|kriegst|hab|gibt's|ne\b)\b", False),
    (
        "aggregated",
        r"\b(optimier\w+|maximier\w+|verbessern|Effizienz|ganzheitlich|maßgeschneidert|innovativ)\b",
        True,
    ),
    ("hype", r"\b(Premium|Experten\w+|führend\w*|einzigartig\w*|100%)\b", True),
    (
        "R21 slop S4 opener",
        r"(?i)\b(die wahrheit ist|kurz gesagt|mein ergebnis|fazit:|das problem ist|und genau das"
        r"|darüber spricht niemand|wir müssen über|stell dir vor|hier ist|das beste daran"
        r"|der clou|am ende des tages)\b",
        True,
    ),
    ("R21 slop S5 question+answer", r"\b(Das Ergebnis|Der Grund|Die Lösung|Warum|Was das heißt)\?", True),
    (
        "R21 slop S16 meta",
        r"(?i)\b(wie du gleich siehst|im folgenden|lass mich|es ist wichtig zu|kurz vorweg"
        r"|wie bereits erwähnt)\b",
        True,
    ),
    ("R21 slop S1 contrast?", r"\bsondern\b|, (nicht|kein\w*) [^,.;„]{1,40}\.", False),
    ("R21 slop S2 colon reveal?", r"[a-zäöüß)] ?: [A-ZÄÖÜ0-9]", False),
    (
        "R21 slop S6 fragment?",
        r"(?:^|[.?] )[A-ZÄÖÜ][^ .?:]*(?: [^ .?:]+){0,2}(?<!\d)\.(?: |$)",
        False,
    ),
    (
        "R21 slop S13 abstract",
        r"\b(Klarheit|Potenzial|Mehrwert|Hebel|nahtlos\w*|essenziell\w*|spannend\w*|beweist)\b",
        False,
    ),
    ("R21 slop S15 hedge", r"\b(sehr|vor allem|im Grunde|eher)\b", False),
]

Finding = tuple[str, bool, list[str]]


def _lines(text: str) -> list[str]:
    text = re.sub(r"<!--.*?-->", "", text, flags=re.S)  # writer notes are not text
    out = []
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("!["):  # image lines only; headings are copy too
            continue
        out.append(line)
    return out


def check(text: str) -> list[Finding]:
    """Return every rule that fires, with up to six line excerpts around the first hit."""
    lines = _lines(text)
    findings: list[Finding] = []
    for name, pattern, hard in CHECKS:
        hits: list[str] = []
        for line in lines:
            match = re.search(pattern, line)
            if match:
                i = match.start()
                hits.append(f"…{line[max(0, i - 50):i + 60]}…")
        if hits:
            findings.append((name, hard, hits[:6]))
    return findings


def report(findings: Iterable[Finding], out: TextIO) -> int:
    """Print the findings; return the number of hard failures."""
    bad = 0
    for name, hard, hits in findings:
        bad += hard
        print(f"{'✗' if hard else '~'} {name}", file=out)
        for hit in hits:
            print(f"    {hit}", file=out)
    print("CLEAN" if not bad else f"FAILING: {bad}", file=out)
    return bad


def main(argv: list[str] | None = None, stdin: TextIO | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if not args or args in (["-h"], ["--help"]):
        print((__doc__ or "").strip(), file=sys.stderr)
        return 2
    sources: list[tuple[str, str]] = []
    if args == ["--stdin"]:
        sources.append(("<stdin>", (stdin or sys.stdin).read()))
    else:
        for arg in args:
            path = Path(arg)
            try:
                sources.append((str(path), path.read_text(encoding="utf-8")))
            except OSError as err:
                print(f"error: cannot read {path}: {err.strerror}", file=sys.stderr)
                return 2
    bad = 0
    for label, text in sources:
        if len(sources) > 1:
            print(f"== {label}")
        bad += report(check(text), sys.stdout)
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
