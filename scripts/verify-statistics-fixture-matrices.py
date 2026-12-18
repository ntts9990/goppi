"""Verify the serialized sampling matrices with Python's documented generator."""

import json
import random
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1] / "fixtures" / "statistics-contract"


def fixture(name: str) -> dict:
    return json.loads((ROOT / name).read_text(encoding="utf-8"))


for name, seed, size in (
    ("common-12-v1.json", 20261215, 12),
    ("common-13-v1.json", 20261216, 13),
    ("common-threshold-equal-v1.json", 20261217, 6),
    ("common-threshold-below-v1.json", 20261217, 6),
    ("common-zeros-v1.json", 20261218, 2),
    ("common-endpoint-v1.json", 20261219, 2),
    ("common-negative-v1.json", 20261220, 2),
):
    data = fixture(name)
    policy = data["policy"]
    rng = random.Random(seed)
    indices = [[rng.randrange(size) for _ in range(size)] for _ in range(64)]
    assert policy["bootstrap_indices"] == indices, name
    if size > 12:
        signs = [[rng.choice((-1, 1)) for _ in range(size)] for _ in range(64)]
        assert policy["sign_vectors"] == signs, name
    else:
        assert "sign_vectors" not in policy, name
    print(f"{name}: matrix verified")

assert fixture("common-missing-v1.json")["policy"]["bootstrap_indices"] == fixture(
    "common-12-v1.json"
)["policy"]["bootstrap_indices"]
assert fixture("common-one-case-v1.json")["policy"]["bootstrap_indices"] == [
    [0] for _ in range(64)
]
print("common-missing-v1.json: shared matrix verified")
print("common-one-case-v1.json: fixed matrix verified")
