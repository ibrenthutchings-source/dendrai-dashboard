import posture_compare as pc


def r(ref, score, rag, ev=True, name=None):
    return {"risk_ref": ref, "score": score, "rag": rag, "name": name or ref, "evidence": [{"points": 1}] if ev else None}


def test_vanished_risks_are_not_improvement():
    prev = [r("A", 20, "R"), r("B", 16, "R"), r("C", 10, "A"), r("D", 3, "G")]
    cur = [r("A", 20, "R")]
    c = pc.compare(prev, cur)
    assert c["direction"] == "unchanged" and c["matched"] == 1 and len(c["dropped"]) == 3
    assert "improved" not in pc.headline("X", c) and "3 no longer assessed" in pc.headline("X", c)


def test_old_scoring_to_evidence_scoring_is_not_comparable():
    prev = [r("A", 15, "R", ev=False), r("B", 15, "R", ev=False)]
    cur = [r("A", 3, "G"), r("B", 14.8, "A")]
    c = pc.compare(prev, cur)
    assert c["basis_changed"] and c["direction"] == "not_comparable"
    assert "not comparable" in pc.headline("NVDA", c)


def test_like_for_like_direction_uses_matched_only():
    prev = [r("A", 20, "R"), r("B", 10, "A")]
    cur = [r("A", 12, "A"), r("B", 10, "A"), r("N", 25, "R")]
    c = pc.compare(prev, cur)
    assert c["direction"] == "improved" and c["avg_delta"] == -4.0
    assert c["added"] == ["N"] and c["rag_delta"] == {"R": -1, "A": 1, "G": 0}
    assert c["moves"][0]["risk_ref"] == "A" and c["moves"][0]["crossed"]


def test_worsened_and_small_moves_ignored():
    c = pc.compare([r("A", 5, "G"), r("B", 10, "A")], [r("A", 16, "R"), r("B", 10.5, "A")])
    assert c["direction"] == "worsened" and [m["risk_ref"] for m in c["moves"]] == ["A"]


def test_no_overlap():
    c = pc.compare([r("A", 5, "G")], [r("B", 5, "G")])
    assert c["direction"] == "not_comparable" and "no risks in common" in pc.headline("X", c)
