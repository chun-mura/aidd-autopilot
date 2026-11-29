"""A repository with no npm lockfile. Its dependencies come from requirements.txt through the declared setup."""

import six


def greeting() -> str:
    return six.text_type("hello")
