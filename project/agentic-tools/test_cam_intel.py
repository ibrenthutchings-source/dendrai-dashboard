"""Critical audit matters and the auditor's ICFR opinion (cam_intel), plus the 10-K extraction fixes
that make them findable (split-word headings, heading tables, auditor-report tables)."""
import cam_intel as c
import edgar_tool
import icfr_intel as i

DEFN = ("The critical audit matters communicated below are matters arising from the current period audit of the financial "
        "statements that were communicated or required to be communicated to the audit committee and that: (1) relate to "
        "accounts or disclosures that are material to the financial statements and (2) involved our especially challenging, "
        "subjective or complex judgments.")

# Deloitte / PwC / KPMG layout: plain paragraphs
PLAIN = f"""Report of Independent Registered Public Accounting Firm

Opinion on the Financial Statements

Critical Audit Matters

{DEFN}

Revenue Recognition

Critical Audit Matter Description

As described in Note 2 to the financial statements, the Company recognizes revenue when control of the promised goods transfers to the customer, which involves significant judgment over variable consideration.

How the Critical Audit Matter Was Addressed in the Audit

We tested the controls over revenue.

Goodwill Impairment Assessment

Critical Audit Matter Description

As described in Note 7 to the financial statements, goodwill of $4.1 billion is tested annually for impairment using a discounted cash flow model.

How the Critical Audit Matter Was Addressed in the Audit

We evaluated the assumptions.

/s/ Deloitte & Touche LLP

We have served as the Company's auditor since 1999.
"""

# EY layout: each matter is a table, which the extractor now keeps
TABLE_STYLE = f"""Critical Audit Matter

The critical audit matter communicated below is a matter arising from the current period audit of the financial statements that was communicated or required to be communicated to the audit committee and that: (1) relates to accounts or disclosures that are material to the financial statements and (2) involved our especially challenging, subjective or complex judgments.

Uncertain Tax Positions

Description of the matter

As discussed in Note 12 of the consolidated financial statements, the Company recognizes uncertain tax positions and measures unrecognized tax benefits related to various matters.

How we addressed the matter in our audit

We obtained an understanding of the controls.

/s/ Ernst & Young LLP

We have served as the Company's auditor since 2002.
"""

NO_CAM = f"""Critical Audit Matters

Critical audit matters are matters arising from the current period audit of the financial statements that were communicated or required to be communicated to the audit committee. We determined that there are no critical audit matters.

/s/ Small Auditor LLP
"""


def test_plain_layout_finds_each_cam_with_note_and_category():
    out = c.analyze(PLAIN)
    items = out["cams"]["items"]
    assert [x["title"] for x in items] == ["Revenue Recognition", "Goodwill Impairment Assessment"]
    assert items[0]["note"] == "Note 2" and items[1]["note"] == "Note 7"
    assert items[0]["tx"] == "TX-FRQ" and items[1]["tx"] == "TX-FRQ"


def test_table_layout_finds_cam_and_maps_tax_to_regulatory():
    items = c.analyze(TABLE_STYLE)["cams"]["items"]
    assert len(items) == 1 and items[0]["title"] == "Uncertain Tax Positions"
    assert items[0]["tx"] == "TX-REG" and items[0]["note"] == "Note 12"


def test_cams_score_lightly_and_are_capped_per_category():
    ev = c.analyze(PLAIN)["evidence"]
    pts = sum(e["points"] for e in ev["TX-FRQ"])
    assert 0 < pts <= c.CAM_CAP_PER_CATEGORY + 1e-9
    many = DEFN.join(["\n\nMatter %d\n\nDescription of the matter\n\nAs described in Note %d the revenue estimate is complex and judgmental.\n\n" % (n, n) for n in range(6)])
    ev2 = c.analyze("Critical Audit Matters\n\n" + DEFN + many + "\n/s/ X LLP")["evidence"]
    assert sum(e["points"] for e in ev2.get("TX-FRQ", [])) <= c.CAM_CAP_PER_CATEGORY + 1e-9


def test_no_cam_is_an_assessed_benign_result():
    out = c.analyze(NO_CAM)
    assert out["cams"]["found"] and out["cams"]["none_communicated"] and out["cams"]["items"] == []
    assert all(e["points"] == 0 for items in out["evidence"].values() for e in items)


def test_missing_auditor_report_yields_no_evidence_not_a_clean_bill():
    out = c.analyze("Item 1. Business. We make widgets.")
    assert out["cams"]["found"] is False and out["evidence"] == {}


ADVERSE = ("Opinion on Internal Control over Financial Reporting\n\nWe have audited the Company's internal control over financial reporting. "
           "In our opinion, because of the effect of the material weakness described above, the Company has not maintained, in all material "
           "respects, effective internal control over financial reporting as of December 31, 2025.")
CLEAN = ("Opinion on Internal Control Over Financial Reporting\n\nIn our opinion, the Company maintained, in all material respects, "
         "effective internal control over financial reporting as of May 31, 2026.")


def test_adverse_auditor_opinion_contradicting_management_scores_high():
    out = c.analyze(ADVERSE, mgmt_icfr_effective=True)
    assert out["icfr_opinion"] == "adverse" and "auditor_icfr_adverse" in out["flags"]
    assert sum(e["points"] for e in out["evidence"]["TX-AUD"]) == 2.5


def test_adverse_opinion_is_not_double_counted_when_management_already_says_not_effective():
    out = c.analyze(ADVERSE, mgmt_icfr_effective=False)
    assert sum(e["points"] for e in out["evidence"]["TX-AUD"]) == 0.0


def test_clean_opinion_is_benign():
    assert c.analyze(CLEAN)["icfr_opinion"] == "unqualified"


# ---- extraction fixes -------------------------------------------------------------------------

def test_split_word_headings_are_joined_so_item_9a_is_found():
    html = ("<p>Item 9A. Control</p>" .replace("Control", "Control<span>s</span>") +
            "<p>and Procedures</p><p>Based on that evaluation, our CEO and CFO concluded that our disclosure controls and procedures "
            "were effective. " + "Management concluded that internal control over financial reporting was effective. " * 8 + "</p><p>Item 9B. Other Information</p>")
    out = i.analyze(edgar_tool._strip_html(html))
    assert out["item_9a"]["found"] is True


def test_item_9a_found_without_a_heading_from_its_own_content():
    body = "x. " * 400 + ("\n\nBased on that evaluation, our principal executive officer concluded that our disclosure controls and procedures "
                          "were effective as of year end. Management concluded that internal control over financial reporting was effective. " * 4)
    body += "\n\nOther Information\n\nNone.\n\nPART III"
    assert i.analyze(body)["item_9a"]["found"] is True


def test_auditor_report_tables_survive_html_stripping():
    html = ("<p>Critical Audit Matter</p><table><tr><td>Uncertain Tax Positions</td></tr><tr><td>Description of the matter</td></tr>"
            "<tr><td>As discussed in Note 12 the Company recognizes uncertain tax positions.</td></tr></table>")
    assert "Uncertain Tax Positions" in edgar_tool._strip_html(html)
