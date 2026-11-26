import contextlib
import io
import tempfile
import unittest
from pathlib import Path

import check_text as m


def names(text):
    return [name for name, _hard, _hits in m.check(text)]


def hard_names(text):
    return [name for name, hard, _hits in m.check(text) if hard]


class GateRulesTest(unittest.TestCase):
    def test_clean_text_has_no_hard_findings(self):
        text = "Du weißt, wer zu dir kommt und womit. Mehr musst du nicht wissen.\n"
        self.assertEqual(hard_names(text), [])

    def test_em_dash_and_exclamation_fail(self):
        self.assertIn("R1 dash", hard_names("Das ist gut — wirklich!\n"))
        self.assertIn("R2 !", hard_names("Das ist gut — wirklich!\n"))

    def test_straight_quotes_fail_german_quotes_pass(self):
        self.assertIn("R3 quotes", hard_names('Sie sagt "Weiß ich nicht".\n'))
        self.assertEqual(hard_names("Sie sagt „Weiß ich nicht“.\n"), [])

    def test_corporate_wir_fails_inclusive_wir_is_advisory(self):
        self.assertIn("R4 corporate Wir", hard_names("Wir bieten dir eine Website.\n"))
        text = "Was du brauchst, klären wir im Erstgespräch.\n"
        self.assertNotIn("R4 corporate Wir", hard_names(text))
        self.assertIn("R4 wir: inclusive?", names(text))

    def test_sie_form_and_vocabulary_fail(self):
        self.assertIn("R5 Sie", hard_names("Ihre Website wartet.\n"))
        self.assertIn("vocab", hard_names("Mehr Leads für deine Praxis.\n"))

    def test_slop_openers_fail_and_colon_reveal_is_advisory(self):
        self.assertIn("R21 slop S4 opener", hard_names("Die Wahrheit ist: du brauchst Texte.\n"))
        text = "Das Ergebnis: Mehr Ruhe.\n"
        self.assertIn("R21 slop S2 colon reveal?", names(text))
        self.assertNotIn("R21 slop S2 colon reveal?", hard_names(text))

    def test_headings_are_checked_like_body_text(self):
        self.assertIn("R2 !", hard_names("# Jetzt starten!\n"))

    def test_writer_notes_and_image_lines_are_ignored(self):
        text = "<!-- TODO: fix this! -->\n![alt text!](img.png)\nEin Satz.\n"
        self.assertEqual(hard_names(text), [])

    def test_hits_carry_the_line_excerpt(self):
        findings = {name: hits for name, _hard, hits in m.check("Hallo Welt!\n")}
        self.assertTrue(any("Hallo Welt!" in hit for hit in findings["R2 !"]))


class CliTest(unittest.TestCase):
    def run_main(self, argv, stdin=""):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            code = m.main(argv, stdin=io.StringIO(stdin))
        return code, out.getvalue()

    def test_clean_file_prints_clean_and_exits_zero(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "t.txt"
            path.write_text("Du beantwortest Fragen zu deiner Praxis.\n", encoding="utf-8")
            code, out = self.run_main([str(path)])
        self.assertEqual(code, 0)
        self.assertIn("CLEAN", out)

    def test_failing_file_prints_failing_count_and_exits_one(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "t.txt"
            path.write_text("Toll!\n", encoding="utf-8")
            code, out = self.run_main([str(path)])
        self.assertEqual(code, 1)
        self.assertIn("✗ R2 !", out)
        self.assertIn("FAILING: 1", out)

    def test_stdin_mode_reads_the_text(self):
        code, out = self.run_main(["--stdin"], stdin="Ein Satz — mit Strich.\n")
        self.assertEqual(code, 1)
        self.assertIn("R1 dash", out)

    def test_several_files_are_checked_together(self):
        with tempfile.TemporaryDirectory() as tmp:
            a = Path(tmp) / "a.txt"
            b = Path(tmp) / "b.txt"
            a.write_text("Sauber.\n", encoding="utf-8")
            b.write_text("Nicht sauber!\n", encoding="utf-8")
            code, out = self.run_main([str(a), str(b)])
        self.assertEqual(code, 1)
        self.assertIn("b.txt", out)

    def test_missing_file_is_an_error_exit_two(self):
        code, out = self.run_main(["/nonexistent/file.txt"])
        self.assertEqual(code, 2)


if __name__ == "__main__":
    unittest.main()
