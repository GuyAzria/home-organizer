"""The home screen's "Shopping List" count is the length of the shopping list.

The count came from `order_qty > 0`. order_qty defaults to 1, so it counted
nearly every item in the house: a list holding one product showed dozens on
the home screen and on the Home at a glance card. The list itself is every
item that has run out (quantity = 0) and was not taken off it
(shop_dismissed). The count must be exactly that, whatever happens to it.

Run for real against SQLite, with database.py as it ships: async_init_db
builds the schema, async_get_view_data reads the list the shopping screen and
the shopping card show, async_get_dashboard_data the count.

[ADDED v2026.12.27 | 2026-12-27] Purpose: the regression suite for that fix.
"""
import asyncio
import datetime as _dt
import importlib
import os
import pathlib
import sqlite3
import sys
import tempfile
import types

ROOT = pathlib.Path(__file__).resolve().parent.parent / "custom_components" / "home_organizer"
FAIL = 0
TODAY = _dt.datetime(2026, 12, 27, 10, 0, 0)


def check(name, cond, detail=""):
    global FAIL
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else "  " + str(detail)))
    if not cond:
        FAIL += 1


def stub(name, **attrs):
    m = types.ModuleType(name)
    m.__dict__.update(attrs)
    sys.modules[name] = m
    return m


dt_stub = stub("homeassistant.util.dt", now=lambda *a, **k: TODAY, utcnow=lambda: TODAY,
               as_local=lambda d: d, DEFAULT_TIME_ZONE=_dt.timezone.utc)
stub("homeassistant", util=stub("homeassistant.util", dt=dt_stub))
pkg = types.ModuleType("hoint")
pkg.__path__ = [str(ROOT)]          # submodules load; __init__.py does not run
sys.modules["hoint"] = pkg
db = importlib.import_module("hoint.database")


class Config:
    def __init__(self, base):
        self.base = base

    def path(self, *p):
        return os.path.join(self.base, *p)


class Entries:
    def async_entries(self, domain=None):
        return []


class Hass:
    def __init__(self, base, path):
        self.config = Config(base)
        self.config_entries = Entries()
        self.data = {"home_organizer": {"config": {
            "db_path": path,
            "img_path": os.path.join(base, "www", "imgs"),
            "url_prefix": "/local/home_organizer_images"}}}

    async def async_add_executor_job(self, fn, *args):
        return fn(*args)


def add(path, name, qty, kind="item", order_qty=1):
    con = sqlite3.connect(path)
    cur = con.execute("INSERT INTO items (name, type, quantity, order_qty, category, "
                      "level_1, level_2, item_date) VALUES (?,?,?,?,?,?,?,?)",
                      (name, kind, qty, order_qty, "Food", "Kitchen", "Fridge", "2026-12-01"))
    con.commit()
    rid = cur.lastrowid
    con.close()
    return rid


def run_sql(path, sql, args=()):
    con = sqlite3.connect(path)
    con.execute(sql, args)
    con.commit()
    con.close()


async def listed(hass):
    out = await db.async_get_view_data(hass, [], "", None, True)
    return sorted(i["name"] for i in out["shopping_list"])


async def counted(hass):
    return (await db.async_get_dashboard_data(hass))["counts"]


async def main():
    base = tempfile.mkdtemp(prefix="ho_count_")
    path = os.path.join(base, "ho.db")
    hass = Hass(base, path)
    await db.async_init_db(hass)

    check("empty house: nothing to buy", (await counted(hass))["shopping"] == 0 and await listed(hass) == [])

    # The user's house: plenty in stock, every row with the default
    # order_qty of 1, and ONE thing that has run out.
    for i in range(30):
        add(path, f"Stocked {i:02d}", 2)
    milk = add(path, "Milk", 0)
    c = await counted(hass)
    check("one item on the list: the home screen says 1, not 31",
          c["shopping"] == 1 and await listed(hass) == ["Milk"], (c["shopping"], await listed(hass)))

    # What is not on the list is not counted, whatever its order_qty says.
    add(path, "Big order, in stock", 5, order_qty=12)
    add(path, "Pantry box", 0, kind="folder")
    add(path, "Scanned, not confirmed", 0, kind="pending")
    eggs = add(path, "Eggs", 0, order_qty=6)
    add(path, "Order quantity zero", 0, order_qty=0)
    names = await listed(hass)
    c = await counted(hass)
    check("count == list, item by item", c["shopping"] == len(names) == 3, (c["shopping"], names))
    check("an order quantity of 0 is still on the list, and counted",
          "Order quantity zero" in names)
    check("in stock, a box, an unconfirmed scan: none counted",
          not {"Big order, in stock", "Pantry box", "Scanned, not confirmed"} & set(names))

    # Taken off the list with the card's bin.
    await db.async_set_shopping_dismissed(hass, [milk], True)
    names = await listed(hass)
    c = await counted(hass)
    check("taken off the list: the count drops with it",
          c["shopping"] == len(names) == 2 and "Milk" not in names, (c["shopping"], names))
    check("taken off the list is still out of stock", c["out_of_stock"] == 3, c["out_of_stock"])

    # Bought: restocked, so off the list by itself.
    run_sql(path, "UPDATE items SET quantity = 4 WHERE id = ?", (eggs,))
    names = await listed(hass)
    c = await counted(hass)
    check("bought: off the list and out of the count",
          c["shopping"] == len(names) == 1 and "Eggs" not in names, (c["shopping"], names))

    # Runs out again: back on the list by itself (the restock trigger cleared
    # the dismissal), and back in the count.
    run_sql(path, "UPDATE items SET quantity = 2 WHERE id = ?", (milk,))
    run_sql(path, "UPDATE items SET quantity = 0 WHERE id = ?", (milk,))
    names = await listed(hass)
    c = await counted(hass)
    check("runs out again: listed and counted again",
          c["shopping"] == len(names) == 2 and "Milk" in names, (c["shopping"], names))

    # An old database, from before shop_dismissed existed: the migration adds
    # the column and the count still agrees with the list. Its table is the
    # shape test_shop_dismiss_db.py uses for one; created_at is in every real
    # one, from the original CREATE TABLE.
    old = os.path.join(base, "old.db")
    con = sqlite3.connect(old)
    con.execute("CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, "
                "type TEXT DEFAULT 'item', quantity INTEGER DEFAULT 1, category TEXT, "
                "level_1 TEXT, level_2 TEXT, level_3 TEXT, item_date TEXT, "
                "created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)")
    con.executemany("INSERT INTO items (name, type, quantity, category, level_1, level_2) "
                    "VALUES (?,?,?,?,?,?)",
                    [("Old stocked", "item", 3, "Food", "Kitchen", "Fridge"),
                     ("Old empty", "item", 0, "Food", "Kitchen", "Fridge")])
    con.commit()
    con.close()
    old_hass = Hass(base, old)
    await db.async_init_db(old_hass)
    c = await counted(old_hass)
    check("old database: counted as listed",
          c["shopping"] == 1 and await listed(old_hass) == ["Old empty"], (c["shopping"], await listed(old_hass)))


asyncio.run(main())
print("ALL PASSED" if not FAIL else f"{FAIL} FAILED")
sys.exit(1 if FAIL else 0)
