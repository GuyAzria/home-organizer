"""Backend checks for the dashboard cards, without Home Assistant installed.

The real handler is cut out of __init__.py with the AST and run against stub
objects; the registration calls are checked against the signatures they must
match (RULE 33a.2, RULE 33a.3)."""
import ast
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent / "custom_components" / "home_organizer"
SRC = (ROOT / "__init__.py").read_text(encoding="utf-8")
TREE = ast.parse(SRC)
FAIL = 0


def check(name, cond, detail=""):
    global FAIL
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else "  " + detail))
    if not cond:
        FAIL += 1


def const(name):
    for node in TREE.body:
        if isinstance(node, ast.Assign) and any(
                isinstance(t, ast.Name) and t.id == name for t in node.targets):
            return ast.literal_eval(node.value)
    return None


# ---- the handler, executed -------------------------------------------------
fn = next(n for n in TREE.body
          if isinstance(n, ast.FunctionDef) and n.name == "websocket_subscribe_updates")
check("handler is a plain @callback function (not a coroutine)",
      [ast.unparse(d) for d in fn.decorator_list] == ["callback"])

module = ast.Module(body=[fn], type_ignores=[])
ns = {}


class StubWS:
    @staticmethod
    def event_message(iden, event):
        return {"id": iden, "type": "event", "event": event}


class Bus:
    def __init__(self):
        self.listeners = {}

    def async_listen(self, event_type, cb):
        self.listeners.setdefault(event_type, []).append(cb)

        def remove():
            self.listeners[event_type].remove(cb)
        return remove

    def fire(self, event_type, data=None):
        class E:
            pass
        e = E()
        e.event_type = event_type
        e.data = data or {}
        for cb in list(self.listeners.get(event_type, [])):
            cb(e)


class Hass:
    def __init__(self):
        self.bus = Bus()


class Conn:
    def __init__(self):
        self.subscriptions = {}
        self.sent = []
        self.results = []

    def send_message(self, m):
        self.sent.append(m)

    def send_result(self, iden, result=None):
        self.results.append((iden, result))


ns.update({"callback": lambda f: f, "websocket_api": StubWS,
           "DB_UPDATE_EVENT": const("DB_UPDATE_EVENT")})
exec(compile(module, "__init__.py", "exec"), ns)
handler = ns["websocket_subscribe_updates"]

hass, conn = Hass(), Conn()
handler(hass, conn, {"id": 7, "type": "home_organizer/subscribe_updates"})
check("subscription stored under the message id", 7 in conn.subscriptions)
check("result sent once", conn.results == [(7, None)], repr(conn.results))
hass.bus.fire("home_organizer_db_update", {"secret": "x", "item": "y"})
check("event forwarded with a constant payload only",
      conn.sent == [{"id": 7, "type": "event", "event": {"changed": True}}], repr(conn.sent))
hass.bus.fire("some_other_event", {"a": 1})
check("other events are not forwarded", len(conn.sent) == 1)
conn.subscriptions.pop(7)()
hass.bus.fire("home_organizer_db_update")
check("unsubscribing removes the listener", len(conn.sent) == 1)
check("listener list empty after unsubscribe",
      not hass.bus.listeners.get("home_organizer_db_update"))

# ---- the three sides agree (RULE 33a.2) ------------------------------------
ws_type = const("WS_SUBSCRIBE_UPDATES")
check("command type", ws_type == "home_organizer/subscribe_updates", repr(ws_type))
front = (ROOT / "frontend" / "cards" / "ho-cards-impl.js").read_text(encoding="utf-8")
check("the cards send exactly this type",
      re.search(r"SUBSCRIBE_TYPE = '([^']+)'", front).group(1) == ws_type)
event_name = const("DB_UPDATE_EVENT")
check("event constant is the event every write fires",
      event_name == "home_organizer_db_update"
      and SRC.count('async_fire("home_organizer_db_update")') > 5)

reg = [n for n in ast.walk(TREE) if isinstance(n, ast.Call)
       and ast.unparse(n.func) == "websocket_api.async_register_command"
       and len(n.args) >= 3 and ast.unparse(n.args[1]) == "WS_SUBSCRIBE_UPDATES"]
check("registered once", len(reg) == 1, str(len(reg)))
if reg:
    a = reg[0].args
    check("register(hass, command, handler, schema) order",
          [ast.unparse(x) for x in a[:3]] == ["hass", "WS_SUBSCRIBE_UPDATES",
                                              "websocket_subscribe_updates"])
    schema = ast.unparse(a[3])
    check("schema declares the type and nothing else",
          "vol.Required('type'): WS_SUBSCRIBE_UPDATES" in schema
          and schema.count("vol.") == 1, schema)

# ---- the module registration -----------------------------------------------
adds = [n for n in ast.walk(TREE) if isinstance(n, ast.Call)
        and ast.unparse(n.func) == "frontend.add_extra_js_url"]
rems = [n for n in ast.walk(TREE) if isinstance(n, ast.Call)
        and ast.unparse(n.func) == "frontend.remove_extra_js_url"]
check("add_extra_js_url(hass, url) called once", len(adds) == 1
      and [ast.unparse(x) for x in adds[0].args] == ["hass", "cards_url"])
check("remove_extra_js_url(hass, url) on re-setup and on unload", len(rems) == 2
      and all(ast.unparse(r.args[0]) == "hass" for r in rems))
setup = next(n for n in TREE.body if isinstance(n, ast.AsyncFunctionDef)
             and n.name == "async_setup_entry")
unload = next(n for n in TREE.body if isinstance(n, ast.AsyncFunctionDef)
              and n.name == "async_unload_entry")
in_setup = [r for r in rems if setup.lineno <= r.lineno <= setup.end_lineno]
in_unload = [r for r in rems if unload.lineno <= r.lineno <= unload.end_lineno]
check("one removal in setup, one in unload", len(in_setup) == 1 and len(in_unload) == 1)
check("removal in setup comes before the add", in_setup and adds
      and in_setup[0].lineno < adds[0].lineno)
check("module path is a shipped file",
      (ROOT / "frontend" / const("CARDS_MODULE")).is_file())
check("callback imported from homeassistant.core",
      any(isinstance(n, ast.ImportFrom) and n.module == "homeassistant.core"
          and any(a.name == "callback" for a in n.names) for n in TREE.body))

# ---- no blocking I/O in the new code ---------------------------------------
new_code = ast.unparse(fn)
check("handler does no I/O", not re.search(r"\bopen\(|os\.|shutil|requests|sleep", new_code))

print(f"backend: {FAIL} failed")
sys.exit(1 if FAIL else 0)
