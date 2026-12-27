"""manifest.json categories, against the rules hassfest applies at the
2026.12.0 tag (quoted from script/hassfest/manifest.py) and the values on the
official category list. A copy of the rules, not hassfest itself: the real
verdict is the hassfest GitHub Action."""
import json
import pathlib
import re
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent / ".pylib"))
import voluptuous as vol  # noqa: E402

MANIFEST = pathlib.Path(__file__).resolve().parent.parent / "custom_components" / "home_organizer" / "manifest.json"
m = json.loads(MANIFEST.read_text(encoding="utf-8"))
cats = m.get("categories")
FAIL = 0


def check(name, ok, detail=""):
    global FAIL
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else "  " + str(detail)))
    FAIL += not ok


SCHEMA = vol.All([vol.Match(r"^[a-z0-9_]+(\.[a-z0-9_]+)?$")], vol.Length(min=1, max=3), vol.Unique())


def implied(values):
    return [c for c in values if "." in c and c.partition(".")[0] in values]


def accepts(v):
    try:
        SCHEMA(v)
        return True
    except vol.Invalid:
        return False


check("categories present", isinstance(cats, list), cats)
check("schema: format, 1-3 entries, unique", accepts(cats), cats)
check("no parent listed beside its own subcategory", not implied(cats), implied(cats))
# From homeassistant/components/homeassistant/strings.json (core dev), the
# integration_category section.
KNOWN = {"productivity_information", "productivity_information.calendars_todos",
         "productivity_information.documents_photos", "productivity_information.shopping_groceries",
         "finance", "ai_voice", "ai_voice.ai_models", "ai_voice.image_recognition",
         "ai_voice.speech", "ai_voice.voice_assistants",
         "appliances_cleaning", "appliances_cleaning.cleaning", "appliances_cleaning.cooking",
         "appliances_cleaning.laundry"}
check("every value is on the official list", all(c in KNOWN for c in cats), [c for c in cats if c not in KNOWN])
keys = list(m)
check("key order: domain, name, then alphabetical", keys[:2] == ["domain", "name"] and keys[2:] == sorted(keys[2:]), keys)
check("version is date-based: YYYY.M.D", bool(re.fullmatch(r"20\d\d\.(1[0-2]|[1-9])\.([1-9]|[12]\d|3[01])", m["version"])), m["version"])
# The user's choice: the inventory, storage and shopping lists, the cookbook,
# and the receipts and spending. ai_voice gave way to cooking: three is the most.
check("the chosen three: productivity (inventory, storage, lists), cooking (the cookbook), finance (receipts)",
      cats == ["productivity_information", "appliances_cleaning.cooking", "finance"], cats)
check("as many as allowed: three is the maximum", len(cats) == 3 and not accepts(cats + ["pets"]))
for label, v in [("four entries", ["finance", "pets", "water", "energy"]), ("duplicate", ["finance", "finance"]),
                 ("empty", []), ("capitals", ["Finance"]), ("two dots", ["a.b.c"]), ("not a list", "finance")]:
    check(f"negative: {label} rejected", not accepts(v), v)
check("negative: cooking beside its own parent caught",
      implied(["appliances_cleaning", "appliances_cleaning.cooking"]) == ["appliances_cleaning.cooking"])
check("negative: parent beside subcategory caught",
      implied(["productivity_information", "productivity_information.shopping_groceries"])
      == ["productivity_information.shopping_groceries"])
print("ALL PASSED" if not FAIL else f"{FAIL} FAILED")
sys.exit(1 if FAIL else 0)
