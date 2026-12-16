"""Tranche 3: third-party & technology dependency (TX-3PR) from public sources."""
import allegation_intel as ai
import risk_factor_intel as rfi
import risk_taxonomy as rt
import risk_rating_engine as rre


def test_category_is_appended_has_impact_and_starts_not_assessed():
    assert rt.TAXONOMY_IDS[-1] == "TX-3PR" and rt.TAXONOMY_IDS.index("TX-KEY") == 15
    row = next(r for r in rt.score_taxonomy({})["risks"] if r["id"] == "TX-3PR")
    assert row["impact"] == rre.CATEGORY_IMPACT["Technology"] == 3 and not row["assessed"]


def test_item_1a_third_party_cloud_and_ai_factors_route_to_3pr():
    for h in ("We rely on third-party cloud providers to deliver our services and an outage could harm us.",
              "Our use of artificial intelligence and machine learning may result in reputational harm.",
              "We depend on legacy systems that are costly to maintain.",
              "We outsource key functions to third-party service providers."):
        assert rfi.classify(h)["tx"] == "TX-3PR", h


def test_neighbouring_topics_are_not_captured_by_the_new_rule():
    assert rfi.classify("We depend on a limited number of suppliers for key components.")["tx"] == "TX-OPS"
    assert rfi.classify("A cybersecurity incident could expose personal data.")["tx"] == "TX-CYB"


def test_ai_keyword_matches_only_as_a_whole_word():
    assert rfi.classify("Advances in AI could change our competitive position.")["tx"] == "TX-3PR"
    assert (rfi.classify("The raiding party maintained a said position.") or {}).get("tx") != "TX-3PR"


def test_realised_vendor_incident_is_an_allegation_but_hypothetical_is_not():
    real = "A ransomware attack at a third-party service provider disrupted our order processing in March."
    hypo = "A cyber incident at a third-party vendor could disrupt our operations."
    assert "third_party_incident" in ai.classify_sentence(real)
    assert "third_party_incident" not in ai.classify_sentence(hypo)


def test_incident_type_routes_to_3pr_first_and_only_existing_categories():
    routes = ai.ALLEGATION_TYPES["third_party_incident"]["routes"]
    assert routes[0][0] == "TX-3PR" and all(r[0] in rt.TAXONOMY_IDS for r in routes)
