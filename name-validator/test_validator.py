import unittest

from validator import normalize_name, validate_name


class ValidatorTest(unittest.TestCase):
    def test_normalizes_spaces(self):
        self.assertEqual(normalize_name("  Иван   Петров  "), "Иван Петров")

    def test_accepts_person_names(self):
        for value in (
            "Иван",
            "анна петрова",
            "Анна-Мария Петрова",
            "Д'Артаньян",
            "Мария Сергеевна Иванова",
        ):
            with self.subTest(value=value):
                self.assertTrue(validate_name(value)["valid"])

    def test_rejects_non_name_content(self):
        for value in (
            "Natasha&",
            "Помолитесь за Ивана",
            "Иван, выздоравливай",
            "Иван и Петр",
            "Стол",
            "Хлеб",
            "Чай",
            "Камень",
        ):
            with self.subTest(value=value):
                self.assertFalse(validate_name(value)["valid"])


if __name__ == "__main__":
    unittest.main()
