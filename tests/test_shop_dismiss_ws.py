"""home_organizer/shopping_dismiss: schema, handler and caller agree.

The real handler is cut out of __init__.py with the AST and run against stub
objects. The real schema is evaluated with the real voluptuous (from tests/.pylib
when it is there, see tests/README.md) and fed hostile messages. The card's caller is
read from ho-cards-impl.js (RULE 33a.2, 33a.3, RULE 10, RULE 14)."""
import ast
import asyncio
import pathlib
import re
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent / ".pylib"))
import voluptuous as vol  # noqa: E402

ROOT = pathlib.Path(__file__).resolve().parent.parent / "custom_components" / "home_organizer"
SRC = (ROOT / "__init__.py").read_text(encoding="utf-8")
TREE = ast.parse(SRC)
DB_SRC = (ROOT / "database.py").read_text(encoding="utf-8")
DB_TREE = ast.parse(DB_SRC)
CARD = (ROOT / "frontend" / "cards" / "ho-cards-impl.js").read_text(encoding="utf-8")
FAIL = 0


def check(name, cond, detail=""):
    global FAIL
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else "  " + str(detail)))
    if not cond:
        FAIL += 1


def const(name):
    for node in TREE.body:
        if isinstance(node, ast.Assign) and any(
                isinstance(t, ast.Name) and t.id == name for t in node.targets):
            return ast.literal_eval(node.value)
    return None


WS = const("WS_SHOPPING_DISMISS")
MAX = const("SHOPPING_DISMISS_MAX")
check("command type", WS == "home_organizer/shopping_dismiss", WS)
check("a bound on ids", MAX == 500, MAX)

# ---- the handler, executed -------------------------------------------------
fn = next(n for n in TREE.body
          if isinstance(n, ast.AsyncFunctionDef) and n.name == "websocket_shopping_dismiss")
check("handler is @websocket_api.async_response",
      [ast.unparse(d) for d in fn.decorator_list] == ["websocket_api.async_response"])


class Bus:
    def __init__(self):
        self.fired = []

    def async_fire(self, name, data=None):
        self.fired.append((name, data))


class Hass:
    def __init__(self):
        self.bus = Bus()


class Conn:
    def __init__(self):
        self.results = []

    def send_result(self, iden, result=None):
        self.results.append((iden, result))


class Log:
    def __init__(self):
        self.lines = []

    def error(self, fmt, *a):
        self.lines.append(fmt % a)


calls = []
behaviour = {"result": [], "raise": None}


async def fake_db(hass, ids, dismissed):
    calls.append((ids, dismissed))
    if behaviour["raise"]:
        raise behaviour["raise"]
    return behaviour["result"]


class StubWSAPI:
    @staticmethod
    def async_response(f):
        return f


log = Log()
ns = {"websocket_api": StubWSAPI, "async_set_shopping_dismissed": fake_db,
      "DB_UPDATE_EVENT": "home_organizer_db_update", "_LOGGER": log}
exec(compile(ast.Module(body=[fn], type_ignores=[]), "__init__.py", "exec"), ns)
handler = ns["websocket_shopping_dismiss"]


def run(msg, result=None, raise_=None):
    calls.clear()
    behaviour["result"], behaviour["raise"] = (result or []), raise_
    hass, conn = Hass(), Conn()
    asyncio.run(handler(hass, conn, msg))
    return hass, conn


hass, conn = run({"id": 4, "item_ids": [3, 3, 5, 3], "dismissed": True}, result=[3])
check("each id once, in order, with the flag as sent", calls == [([3, 5], True)], calls)
check("answers the ids the database changed", conn.results == [(4, {"changed": [3]})], conn.results)
check("a change tells every card", hass.bus.fired == [("home_organizer_db_update", None)], hass.bus.fired)

hass, conn = run({"id": 5, "item_ids": [9], "dismissed": False}, result=[])
check("nothing changed: answered as nothing", conn.results == [(5, {"changed": []})], conn.results)
check("nothing changed: no event", hass.bus.fired == [])

secret = "database is locked at C:/config/home_organizer.db token=abc123"
hass, conn = run({"id": 6, "item_ids": [1], "dismissed": True}, raise_=RuntimeError(secret))
check("a failure is answered as a failure, never as changed",
      conn.results == [(6, {"error": "shopping_dismiss_failed"})], conn.results)
check("a failure fires no event", hass.bus.fired == [])
check("the error text stays in the log, not in the answer",
      secret not in repr(conn.results) and any("database is locked" in ln for ln in log.lines))
check("handler does no I/O of its own",
      not re.search(r"\bopen\(|os\.|shutil|requests|sleep|aiosqlite", ast.unparse(fn)))

# ---- the registration and its schema --------------------------------------
reg = [n for n in ast.walk(TREE) if isinstance(n, ast.Call)
       and ast.unparse(n.func) == "websocket_api.async_register_command"
       and len(n.args) >= 4 and ast.unparse(n.args[1]) == "WS_SHOPPING_DISMISS"]
check("registered once", len(reg) == 1, len(reg))
setup = next(n for n in TREE.body if isinstance(n, ast.AsyncFunctionDef)
             and n.name == "async_setup_entry")
schema = None
if reg:
    a = reg[0].args
    check("register(hass, command, handler, schema) order",
          [ast.unparse(x) for x in a[:3]] == ["hass", "WS_SHOPPING_DISMISS", "websocket_shopping_dismiss"])
    check("registered in async_setup_entry", setup.lineno <= reg[0].lineno <= setup.end_lineno)
    ext = a[3]
    check("schema extends the base command schema",
          isinstance(ext, ast.Call) and ast.unparse(ext.func)
          == "websocket_api.BASE_COMMAND_MESSAGE_SCHEMA.extend")
    # HA's base schema: an "id" that is a positive whole number.
    base = vol.Schema({vol.Required("id"): vol.All(vol.Coerce(int), vol.Range(min=1))})
    body = eval(compile(ast.Expression(ext.args[0]), "__init__.py", "eval"),  # noqa: S307
                {"vol": vol, "WS_SHOPPING_DISMISS": WS, "SHOPPING_DISMISS_MAX": MAX})
    schema = base.extend(body)

GOOD = {"id": 1, "type": WS, "item_ids": [1, 2], "dismissed": True}


def accepts(**change):
    msg = dict(GOOD)
    msg.update(change)
    for k in [k for k, v in change.items() if v is ...]:
        del msg[k]
    try:
        return True, schema(msg)
    except vol.Invalid as e:
        return False, str(e)


if schema is not None:
    ok, out = accepts()
    check("a good message passes", ok and out["item_ids"] == [1, 2], out)
    ok, out = accepts(item_ids=["7", 8])
    check("numeric strings become ids", ok and out["item_ids"] == [7, 8], out)
    ok, out = accepts(item_ids=list(range(1, MAX + 1)))
    check("exactly the bound passes", ok, out)
    for label, change in [
        ("no ids", {"item_ids": []}),
        ("id 0", {"item_ids": [0]}),
        ("negative id", {"item_ids": [-3]}),
        ("text id", {"item_ids": ["abc"]}),
        ("SQL in an id", {"item_ids": ["1 OR 1=1"]}),
        ("null id", {"item_ids": [None]}),
        ("ids not a list", {"item_ids": "5"}),
        ("one over the bound", {"item_ids": list(range(1, MAX + 2))}),
        ("flag as text", {"dismissed": "true"}),
        ("flag as number", {"dismissed": 1}),
        ("flag missing", {"dismissed": ...}),
        ("ids missing", {"item_ids": ...}),
        ("an entity_id smuggled in", {"entity_id": "lock.front_door"}),
        ("a service smuggled in", {"service": "lock.unlock"}),
        ("another command's type", {"type": "home_organizer/get_data"}),
    ]:
        ok, out = accepts(**change)
        check(f"refused: {label}", not ok, out)

# ---- the caller ------------------------------------------------------------
m = re.search(r"const DISMISS_TYPE = '([^']+)'", CARD)
check("the card sends exactly this type", m and m.group(1) == WS, m and m.group(1))
m = re.search(r"const DISMISS_MAX = (\d+)", CARD)
check("the card chunks at the same bound", m and int(m.group(1)) == MAX, m and m.group(1))
sends = re.findall(r"callWS\(\{\s*type: DISMISS_TYPE,([^}]*)\}\)", CARD)
check("one call site, sending item_ids and dismissed only",
      len(sends) == 1 and " ".join(sends[0].split())
      == "item_ids: ids.slice(i, i + DISMISS_MAX), dismissed,", sends)
check("chunked with the bound", "ids.slice(i, i + DISMISS_MAX)" in CARD)

# ---- the database function: signature, call site, bound parameters ---------
dbfn = next(n for n in DB_TREE.body
            if isinstance(n, ast.AsyncFunctionDef) and n.name == "async_set_shopping_dismissed")
check("database signature (hass, item_ids, dismissed)",
      [a.arg for a in dbfn.args.args] == ["hass", "item_ids", "dismissed"])
call = next(n for n in ast.walk(fn) if isinstance(n, ast.Call)
            and ast.unparse(n.func) == "async_set_shopping_dismissed")
check("handler calls it as (hass, ids, flag)",
      [ast.unparse(x) for x in call.args] == ["hass", "ids", "msg['dismissed']"] and not call.keywords,
      ast.unparse(call))
check("imported from .database",
      any(isinstance(n, ast.ImportFrom) and n.module == "database" and n.level == 1
          and any(a.name == "async_set_shopping_dismissed" for a in n.names) for n in TREE.body))
execs = [n for n in ast.walk(dbfn) if isinstance(n, ast.Call) and ast.unparse(n.func) == "db.execute"]
check("every statement is a constant with bound parameters",
      execs and all(isinstance(e.args[0], ast.Constant) and len(e.args) == 2 for e in execs),
      [ast.unparse(e.args[0]) for e in execs])
check("it writes shop_dismissed and nothing else",
      all(re.fullmatch(r"UPDATE items SET shop_dismissed = [01] WHERE .*", " ".join(e.args[0].value.split()))
          for e in execs))
check("it never deletes", "DELETE" not in ast.unparse(dbfn).upper())

print(("ALL PASSED" if not FAIL else f"{FAIL} FAILED"))
sys.exit(1 if FAIL else 0)
