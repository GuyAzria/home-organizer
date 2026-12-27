"""Taking an item off the shopping list without buying or deleting it.

Run for real against SQLite: database.py's own migration (async_init_db)
builds the schema, and database.py and agents/shopping_agent.py are imported
as they ship, with only the Home Assistant modules they need stubbed.

Checks: the column and trigger are added once, to a fresh and to an old
database, with every row intact; async_set_shopping_dismissed changes only
what it should and only its own column; the shopping view and the shopping
assistant both leave a dismissed item out; restocking brings it back by
itself; asking the assistant for it puts it back rather than "already on the
list"; hostile ids change nothing."""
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
TODAY = _dt.datetime(2026, 12, 15, 10, 0, 0)


def check(name, cond, detail=""):
    global FAIL
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else "  " + str(detail)))
    if not cond:
        FAIL += 1


# ---- the modules, as they ship ---------------------------------------------
def stub(name, **attrs):
    m = types.ModuleType(name)
    m.__dict__.update(attrs)
    sys.modules[name] = m
    return m


dt_stub = stub("homeassistant.util.dt", now=lambda *a, **k: TODAY, utcnow=lambda: TODAY,
               as_local=lambda d: d, DEFAULT_TIME_ZONE=_dt.timezone.utc)
ha_util = stub("homeassistant.util", dt=dt_stub)
stub("homeassistant", util=ha_util)
pkg = types.ModuleType("hoint")
pkg.__path__ = [str(ROOT)]          # submodules load; __init__.py does not run
sys.modules["hoint"] = pkg
db = importlib.import_module("hoint.database")


def import_agent():
    """The shopping agent, or the reason it cannot load here.

    Its AI router imports aiohttp and two Home Assistant modules at load time.
    None of them is installed here and none is called by a database tool, so
    each is an empty stand-in; a call into one would fail the test loudly."""
    stub("aiohttp", ClientTimeout=object, ClientSession=object, ClientError=Exception)
    stub("homeassistant.helpers")
    stub("homeassistant.helpers.aiohttp_client", async_get_clientsession=None)
    stub("homeassistant.config_entries", ConfigEntry=object)
    try:
        return importlib.import_module("hoint.agents.shopping_agent"), None
    except Exception as e:      # noqa: BLE001 - reported as a failed check
        return None, repr(e)


class Config:
    def __init__(self, base):
        self.base = base

    def path(self, *p):
        return os.path.join(self.base, *p)


class Bus:
    def __init__(self):
        self.fired = []

    def async_fire(self, name, data=None):
        self.fired.append(name)


class Entries:
    def async_entries(self, domain=None):
        return []


class Hass:
    def __init__(self, base, path):
        self.config = Config(base)
        self.bus = Bus()
        self.config_entries = Entries()
        self.data = {"home_organizer": {"config": {
            "db_path": path,
            "img_path": os.path.join(base, "www", "imgs"),
            "url_prefix": "/local/home_organizer_images"}}}

    async def async_add_executor_job(self, fn, *args):
        return fn(*args)


def add(path, name, qty, kind="item", order_qty=1, l2="Fridge"):
    con = sqlite3.connect(path)
    cur = con.execute("INSERT INTO items (name, type, quantity, order_qty, category, "
                      "level_1, level_2, item_date) VALUES (?,?,?,?,?,?,?,?)",
                      (name, kind, qty, order_qty, "Food", "Kitchen", l2, "2026-12-01"))
    con.commit()
    rid = cur.lastrowid
    con.close()
    return rid


def row(path, rid):
    con = sqlite3.connect(path)
    con.row_factory = sqlite3.Row
    r = con.execute("SELECT * FROM items WHERE id = ?", (rid,)).fetchone()
    con.close()
    return dict(r) if r else None


def all_rows(path):
    con = sqlite3.connect(path)
    con.row_factory = sqlite3.Row
    out = [dict(r) for r in con.execute("SELECT * FROM items ORDER BY id")]
    con.close()
    return out


def run_sql(path, sql, args=()):
    con = sqlite3.connect(path)
    con.execute(sql, args)
    con.commit()
    con.close()


def triggers(path):
    con = sqlite3.connect(path)
    out = [r[0] for r in con.execute(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'ho_shop_dismiss_clear'")]
    con.close()
    return out


async def shop_names(hass):
    out = await db.async_get_view_data(hass, [], "", None, True)
    return sorted(i["name"] for i in out["shopping_list"])


def without(d, *keys):
    return {k: v for k, v in d.items() if k not in keys}


async def main():
    base = tempfile.mkdtemp(prefix="ho_shop_")
    path = os.path.join(base, "ho.db")
    hass = Hass(base, path)

    # ---- a fresh install ------------------------------------------------------
    await db.async_init_db(hass)
    con = sqlite3.connect(path)
    cols = {c[1]: c for c in con.execute("PRAGMA table_info(items)")}
    con.close()
    check("fresh: shop_dismissed column exists, default 0",
          "shop_dismissed" in cols and str(cols["shop_dismissed"][4]) == "0", cols.get("shop_dismissed"))
    check("fresh: the clearing trigger exists", triggers(path) == ["ho_shop_dismiss_clear"])

    milk = add(path, "Milk", 0, order_qty=2)
    eggs = add(path, "Eggs", 0)
    rice = add(path, "Rice", 3)                          # in stock: not on the list
    box = add(path, "Pantry box", 0, kind="folder")     # not an item
    snapshot = all_rows(path)

    await db.async_init_db(hass)                         # a restart
    check("restart: one trigger, rows unchanged",
          triggers(path) == ["ho_shop_dismiss_clear"] and all_rows(path) == snapshot)
    check("new rows start on the list", await shop_names(hass) == ["Eggs", "Milk"])

    # ---- the bin --------------------------------------------------------------
    before = {r["id"]: r for r in all_rows(path)}
    changed = await db.async_set_shopping_dismissed(hass, [milk, rice, box, 99999], True)
    check("only an item on the list is taken off", changed == [milk], changed)
    after = {r["id"]: r for r in all_rows(path)}
    check("its flag is set", after[milk]["shop_dismissed"] == 1, after[milk])
    check("no other column of it is touched",
          without(after[milk], "shop_dismissed") == without(before[milk], "shop_dismissed"))
    check("in-stock item, box and the rest untouched",
          all(after[k] == before[k] for k in (eggs, rice, box)))
    check("the item still exists, still out of stock, where it was",
          after[milk]["quantity"] == 0 and after[milk]["level_2"] == "Fridge"
          and after[milk]["order_qty"] == 2)
    check("the shopping view leaves it out", await shop_names(hass) == ["Eggs"])
    check("twice is a no-op", await db.async_set_shopping_dismissed(hass, [milk], True) == [])

    # ---- undo -----------------------------------------------------------------
    changed = await db.async_set_shopping_dismissed(hass, [milk], False)
    check("put back: reported", changed == [milk], changed)
    check("put back: on the list again, order quantity kept",
          await shop_names(hass) == ["Eggs", "Milk"] and row(path, milk)["order_qty"] == 2)
    check("put back twice is a no-op", await db.async_set_shopping_dismissed(hass, [milk], False) == [])
    check("put back of an item never taken off changes nothing",
          await db.async_set_shopping_dismissed(hass, [eggs, rice], False) == [])

    # ---- bought later: back by itself -----------------------------------------
    await db.async_set_shopping_dismissed(hass, [milk], True)
    run_sql(path, "UPDATE items SET name = 'Milk 3%' WHERE id = ?", (milk,))
    check("an edit that is not a restock keeps it off the list",
          row(path, milk)["shop_dismissed"] == 1)
    run_sql(path, "UPDATE items SET quantity = ?, item_date = ? WHERE id = ?",
            (2, "2026-12-15", milk))                     # update_stock's statement
    check("restocked: the trigger clears the flag", row(path, milk)["shop_dismissed"] == 0)
    run_sql(path, "UPDATE items SET quantity = MAX(0, quantity + ?) WHERE id = ?", (-2, milk))
    check("runs out again: on the list by itself", "Milk 3%" in await shop_names(hass))
    run_sql(path, "UPDATE items SET quantity = 0 WHERE id = ?", (eggs,))
    check("setting 0 on a listed item changes nothing", row(path, eggs)["shop_dismissed"] == 0)

    # ---- hostile input --------------------------------------------------------
    before = all_rows(path)
    for bad in (["1 OR 1=1"], ["0; DROP TABLE items"], [-1], [0], [None]):
        res = await db.async_set_shopping_dismissed(hass, bad, True)
        check(f"hostile id {bad!r}: nothing changed", res == [] and all_rows(path) == before, res)

    # ---- the shopping assistant -------------------------------------------------
    agent, err = import_agent()
    check("the shopping agent imports", agent is not None, err)
    if agent:
        await db.async_set_shopping_dismissed(hass, [eggs], True)
        listed = await agent.execute_tool(hass, "get_shopping_list", {}, {})
        check("assistant: a dismissed item is not on its list",
              "Eggs" not in listed and "Milk" in listed, listed)
        n_before = len(all_rows(path))
        res = await agent.execute_tool(hass, "clear_shopping_list", {}, {})
        check("assistant clear: a dismissed item is not deleted",
              row(path, eggs) is not None and len(all_rows(path)) == n_before - 1, res)
        res = await agent.execute_tool(hass, "remove_from_shopping_list", {"item_name": "Eggs"}, {})
        check("assistant remove: a dismissed item is not deleted",
              row(path, eggs) is not None and "not found" in res, res)
        res = await agent.execute_tool(hass, "complete_shopping_list", {}, {})
        check("assistant complete: a dismissed item is not restocked",
              row(path, eggs)["quantity"] == 0, res)
        res = await agent.execute_tool(hass, "update_shopping_order_qty",
                                       {"item_name": "Eggs", "qty": 5}, {})
        check("assistant order qty: a dismissed item is not changed",
              row(path, eggs)["order_qty"] == 1, res)
        res = await agent.execute_tool(hass, "manage_shopping_list",
                                       {"items": [{"item_name": "Eggs", "requested_qty": 4}]}, {})
        e = row(path, eggs)
        check("assistant add: a dismissed item is put back, not 'already on the list'",
              e["shop_dismissed"] == 0 and e["order_qty"] == 4 and e["quantity"] == 0
              and "back to the shopping list" in res and "ALREADY" not in res, (res, e))
        check("and is on the panel's list again", "Eggs" in await shop_names(hass))
        res = await agent.execute_tool(hass, "manage_shopping_list",
                                       {"items": [{"item_name": "Eggs"}]}, {})
        check("asking again: now already on the list", "ALREADY" in res, res)

    # ---- an existing database, from before the column ---------------------------
    old = os.path.join(base, "old.db")
    con = sqlite3.connect(old)
    con.execute("CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, "
                "type TEXT DEFAULT 'item', quantity INTEGER DEFAULT 1, category TEXT, "
                "level_1 TEXT, level_2 TEXT, level_3 TEXT, item_date TEXT, "
                "created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)")
    con.executemany("INSERT INTO items (name, quantity, category, level_1, level_2) VALUES (?,?,?,?,?)",
                    [("Butter", 0, "Food", "Kitchen", "Fridge"), ("Salt", 5, "Food", "Kitchen", "Shelf")])
    con.commit()
    con.close()
    hass2 = Hass(base, old)
    await db.async_init_db(hass2)
    await db.async_init_db(hass2)                        # and a second start
    rows = all_rows(old)
    check("old database: gains the column and one trigger",
          all("shop_dismissed" in r for r in rows) and triggers(old) == ["ho_shop_dismiss_clear"])
    check("old database: its rows survive, all on/off the list as before",
          [(r["name"], r["quantity"], r["shop_dismissed"] or 0) for r in rows]
          == [("Butter", 0, 0), ("Salt", 5, 0)], rows)
    check("old database: its out-of-stock item is still on the list",
          await shop_names(hass2) == ["Butter"])


asyncio.run(main())
print(("ALL PASSED" if not FAIL else f"{FAIL} FAILED"))
sys.exit(1 if FAIL else 0)
