"""Minimum growth on exact integer amounts in a common unit."""

from dataclasses import asdict, dataclass


@dataclass(frozen=True)
class GrowthScreen:
    metric: str
    base_period: str
    period: str
    unit: str
    base: int
    value: int
    minimum_bps: int

    def __post_init__(self) -> None:
        labels = (self.metric, self.base_period, self.period, self.unit)
        if not all(isinstance(label, str) and label.strip() for label in labels) or self.base_period == self.period:
            raise ValueError("growth screen needs a metric, unit and two distinct periods")
        if any(type(number) is not int for number in (self.base, self.value, self.minimum_bps)) or self.base <= 0:
            raise ValueError("growth screen needs integer amounts, positive base and integer minimum_bps")

    def evaluate(self) -> dict[str, object]:
        return {**asdict(self), "selected": self.value * 10000 >= self.base * (10000 + self.minimum_bps)}

    def replay(self, *, metric: str, base_period: str, period: str, unit: str, base: int, value: int) -> dict:
        """Change only amounts, never the original periods, unit, metric or threshold."""
        if (metric, base_period, period, unit) != (self.metric, self.base_period, self.period, self.unit):
            raise ValueError("growth screen metric, periods or unit differ")
        revised = GrowthScreen(metric, base_period, period, unit, base, value, self.minimum_bps)
        return {"original": self.evaluate(), "revised": revised.evaluate()}