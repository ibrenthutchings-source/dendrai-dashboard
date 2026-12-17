"""Panel sizes saved in the user's preferences are validated server-side."""
import auth_endpoints as ae


def test_clean_panel_sizes_clamps_to_allowed_range():
    out = ae._clean_panel_sizes({"navW": 5000, "railW": 100, "chatW": 400, "topH": 120})
    assert out == {"navW": 420, "railW": 280, "chatW": 400, "topH": 120}


def test_clean_panel_sizes_drops_junk():
    out = ae._clean_panel_sizes({"navW": "wide", "railW": True, "chatW": float("nan"), "topH": None, "evil": 99})
    assert out == {}


def test_clean_panel_sizes_rejects_non_dict():
    assert ae._clean_panel_sizes(None) == {}
    assert ae._clean_panel_sizes([1, 2]) == {}


def test_save_endpoint_only_stores_clean_sizes(monkeypatch):
    saved = {}
    monkeypatch.setattr(ae.auth_db, "set_preferences", lambda uid, prefs: saved.update(uid=uid, prefs=prefs) or True)
    res = ae.set_my_preferences({"panelSizes": {"navW": 9999, "bogus": 1}, "accent": "blue"}, {"id": 7})
    assert saved["uid"] == 7
    assert saved["prefs"] == {"panelSizes": {"navW": 420}, "accent": "blue"}
    assert res["ok"] is True


def test_save_endpoint_leaves_other_preferences_untouched(monkeypatch):
    saved = {}
    monkeypatch.setattr(ae.auth_db, "set_preferences", lambda uid, prefs: saved.update(prefs=prefs) or True)
    ae.set_my_preferences({"accent": "green"}, {"id": 1})
    assert saved["prefs"] == {"accent": "green"}


def test_clean_panel_collapsed_keeps_only_real_booleans():
    assert ae._clean_panel_collapsed({"nav": True, "rail": False, "evil": True}) == {"nav": True, "rail": False}
    assert ae._clean_panel_collapsed({"nav": "yes", "rail": 1}) == {}
    assert ae._clean_panel_collapsed(None) == {}


def test_save_endpoint_stores_clean_collapsed_state(monkeypatch):
    saved = {}
    monkeypatch.setattr(ae.auth_db, "set_preferences", lambda uid, prefs: saved.update(prefs=prefs) or True)
    ae.set_my_preferences({"panelCollapsed": {"nav": True, "x": 1}}, {"id": 3})
    assert saved["prefs"] == {"panelCollapsed": {"nav": True}}
