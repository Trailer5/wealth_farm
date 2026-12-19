"""Validation and ordered assembly of decision evidence and reasons."""


def validate_texts(
    values: tuple[str, ...], name: str, *, required: bool = False,
) -> None:
    if required and not values:
        raise ValueError(f"{name} must not be empty")
    if any(not isinstance(item, str) or not item.strip() for item in values):
        raise ValueError(f"{name} must contain non-blank strings")
    if len(values) != len(set(values)):
        raise ValueError(f"{name} values must be unique")


def merge_texts(*groups: tuple[str, ...]) -> tuple[str, ...]:
    return tuple(dict.fromkeys(item for group in groups for item in group if item.strip()))