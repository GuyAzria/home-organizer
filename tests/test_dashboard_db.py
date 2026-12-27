"""The dashboard's expiry list and count, run for real against SQLite.

database.py is imported as it ships - its own migration (async_init_db)
builds the schema - with only homeassistant.util.dt stubbed, because Home
Assistant is not installed here. Today is pinned to 2026-12-14.

Checks: the exact count past the 60-row cap, the order (what expires next
first, then the most recently expired), each row's own picture fields, no raw
image_path sent on, nothing written, and a database from before icon_spec
upgraded in place with its rows intact."""
import asyncio
import datetime as _dt
import hashlib
import importlib
import os
import pathlib
import sqlite3
import sys
import tempfile
import types

ROOT = pathlib.Path(__file__).resolve().parent.parent / "custom_components" / "home_organizer"
FAIL = 0
TODAY = _dt.datetime(2026, 12, 14, 10, 0, 0)


def check(name, cond, detail=""):
    global FAIL
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else "  " + str(detail)))
    if not cond:
        FAIL += 1


# ---- the module, as it ships ----------------------------------------------
ha = types.ModuleType("homeassistant")
ha_util = types.ModuleType("homeassistant.util")
dt_stub = types.ModuleType("homeassistant.util.dt")
dt_stub.now = lambda *a, **k: TODAY
dt_stub.utcnow = lambda: TODAY
dt_stub.as_local = lambda d: d
dt_stub.DEFAULT_TIME_ZONE = _dt.timezone.utc
ha.util = ha_util
ha_util.dt = dt_stub
sys.modules.update({"homeassistant": ha, "homeassistant.util": ha_util,
                    "homeassistant.util.dt": dt_stub})
pkg = types.ModuleType("hoint")
pkg.__path__ = [str(ROOT)]          # submodules load; __init__.py does not run
sys.modules["hoint"] = pkg
db = importlib.import_module("hoint.database")


class Config:
    def __init__(self, base):
        self.base = base

    def path(self, *p):
        return os.path.join(self.base, *p)


class Hass:
    def __init__(self, base):
        self.config = Config(base)
        self.data = {"home_organizer": {"config": {
            "db_path": os.path.join(base, "ho.db"),
            "img_path": os.path.join(base, "www", "imgs"),
            "url_prefix": "/local/home_organizer_images"}}}

    async def async_add_executor_job(self, fn, *args):
        return fn(*args)


def add_item(path, name, expiry, image_path=None, icon_spec=None, kind="item",
             qty=1, l1="Kitchen", l2="Fridge"):
    con = sqlite3.connect(path)
    con.execute("INSERT INTO items (name, type, quantity, expiry_date, image_path, "
                "icon_spec, category, level_1, level_2) VALUES (?,?,?,?,?,?,?,?,?)",
                (name, kind, qty, expiry, image_path, icon_spec, "Food", l1, l2))
    con.commit()
    con.close()


def digest(path):
    return hashlib.sha256(pathlib.Path(path).read_bytes()).hexdigest()


async def main():
    base = tempfile.mkdtemp(prefix="ho_dash_")
    hass = Hass(base)
    path = hass.data["home_organizer"]["config"]["db_path"]
    await db.async_init_db(hass)

    # ---- empty house --------------------------------------------------------
    out = await db.async_get_dashboard_data(hass)
    check("empty: count is zero, list empty",
          out.get("expiring_counts") == {"total": 0, "expired": 0} and out["expiring"] == [],
          out.get("expiring_counts"))

    # ---- a full house: 66 expired, 3 to come, and rows that must not count --
    start = _dt.date(2026, 10, 1)
    for i in range(65):
        add_item(path, f"Expired {i:02d}", (start + _dt.timedelta(days=i)).isoformat())
    add_item(path, "Old jam", "2026-01-01")
    add_item(path, "Milk", "2026-12-14", image_path="milk.jpg")             # today: not expired
    add_item(path, "Tomato", "2026-12-15",
             image_path="ICON_LIB_ITEM|Food|Vegetables|Tomatoes")
    add_item(path, "Cheese", "2027-01-10", icon_spec='{"shapes": []}')
    add_item(path, "Later", "2027-02-01")                                   # past the window
    add_item(path, "No date", "")
    add_item(path, "Pending", "2026-12-16", kind="pending")                 # not an item yet
    before = digest(path)
    out = await db.async_get_dashboard_data(hass)
    after = digest(path)

    check("count is exact past the cap", out["expiring_counts"] == {"total": 69, "expired": 66},
          out["expiring_counts"])
    rows = out["expiring"]
    check("list still stops at 60", len(rows) == 60, len(rows))
    names = [r["name"] for r in rows]
    check("what expires next comes first, soonest first",
          names[:3] == ["Milk", "Tomato", "Cheese"], names[:5])
    check("then the most recently expired",
          names[3:6] == ["Expired 64", "Expired 63", "Expired 62"], names[3:6])
    check("the cap drops what expired longest ago",
          "Old jam" not in names and "Expired 00" not in names and "Expired 08" in names,
          names[-3:])
    check("out of window, undated and pending rows are not listed",
          not ({"Later", "No date", "Pending"} & set(names)))
    by = {r["name"]: r for r in rows}
    check("a library icon is passed through as its key",
          by["Tomato"]["img"] == "ICON_LIB_ITEM|Food|Vegetables|Tomatoes"
          and by["Tomato"]["icon_spec"] is None, by["Tomato"])
    check("a photo becomes a URL under the configured prefix",
          str(by["Milk"]["img"]).startswith("/local/home_organizer_images/milk.jpg?v="),
          by["Milk"]["img"])
    check("a drawn icon's spec is sent", by["Cheese"]["icon_spec"] == '{"shapes": []}'
          and by["Cheese"]["img"] is None, by["Cheese"])
    check("the raw image_path is never sent", all("image_path" not in r for r in rows))
    check("the count columns are not sent on every row",
          all("n_total" not in r and "n_expired" not in r for r in rows))
    check("location still built, levels still removed",
          by["Milk"]["location"] == "Kitchen / Fridge" and "level_1" not in by["Milk"])
    check("the other parts of the dashboard still arrive",
          out["counts"].get("items") == 71 and isinstance(out["spend"], list), out["counts"])
    check("reading the dashboard writes nothing", before == after)

    # ---- a database from before icon_spec: upgraded in place ---------------
    old = os.path.join(base, "old.db")
    con = sqlite3.connect(old)
    con.execute("CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, "
                "type TEXT DEFAULT 'item', quantity INTEGER DEFAULT 1, expiry_date TEXT, "
                "image_path TEXT, category TEXT, level_1 TEXT, level_2 TEXT, level_3 TEXT)")
    con.execute("INSERT INTO items (name, expiry_date, image_path, category, level_1) "
                "VALUES ('Butter', '2026-12-20', 'ICON_LIB_ITEM|Food|Dairy|Butter', 'Food', 'Kitchen')")
    con.commit()
    con.close()
    hass2 = Hass(base)
    hass2.data["home_organizer"]["config"]["db_path"] = old
    await db.async_init_db(hass2)
    await db.async_init_db(hass2)                       # idempotent: a second start
    con = sqlite3.connect(old)
    cols = [c[1] for c in con.execute("PRAGMA table_info(items)")]
    kept = con.execute("SELECT name, image_path FROM items").fetchall()
    con.close()
    check("old database gains icon_spec", "icon_spec" in cols)
    check("its row survives both starts unchanged",
          kept == [("Butter", "ICON_LIB_ITEM|Food|Dairy|Butter")], kept)
    out = await db.async_get_dashboard_data(hass2)
    check("and its dashboard lists it with its icon",
          [(r["name"], r["img"]) for r in out["expiring"]]
          == [("Butter", "ICON_LIB_ITEM|Food|Dairy|Butter")]
          and out["expiring_counts"] == {"total": 1, "expired": 0}, out["expiring"])


asyncio.run(main())
print(("ALL PASSED" if not FAIL else f"{FAIL} FAILED"))
sys.exit(1 if FAIL else 0)
