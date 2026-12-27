# Home Organizer regression suites

Every defect fixed in this project leaves a suite behind. A suite is added per
feature and never removed: together they are the record of what has already
broken once.

Nothing in this folder ships. The release zip is built by
`.github/workflows/release.yml` with
`git archive HEAD:custom_components/home_organizer`, so only the integration
folder goes into it, and HACS installs that zip (`hacs.json`, `zip_release`).

## Running them

Once, to install what the suites use, inside this folder only:

```bash
npm install --prefix tests
python -m pip install --target tests/.pylib -r tests/requirements.txt
```

Then, from the repository root:

```bash
python tests/run_all.py            # every suite
python tests/run_all.py cards db   # only suites whose name contains a word
```

One line per suite, then a total. The exit status is 0 when everything
passed, 1 when a suite failed, and 2 when something above is not installed.
`tests/node_modules/`, `tests/.pylib/` and `tests/package-lock.json` are in
`.gitignore`.

The runner sets `PYTHONDONTWRITEBYTECODE`, because the Python suites import
`database.py` from the integration. A `__pycache__` left inside
`custom_components/` is reported by the project gate as a shipped development
artifact. Node is found on `PATH`, at its usual Windows location, or from the
`NODE` environment variable.

## What runs where

- `test_*.mjs` runs under Node, in a jsdom page, against the real frontend
  files and the real `translations.csv`. Home Assistant is a recording fake,
  `makeHass` in `setup.mjs`.
- `test_*.py` runs under Python. It uses the real `database.py` against real
  SQLite, or the real websocket handlers cut out of `__init__.py`. Only the
  Home Assistant modules they import are stubbed.

| Suite | Covers |
|---|---|
| `test_cards` | The six dashboard cards: drawing, live refresh, the shopping bin, undo and ⋮ menu, theme, language, and that a failed purchase is never shown as done. |
| `test_view_cards` | The gear-menu **Dashboard cards** screen, including every case in which it must not write a dashboard. |
| `test_picker` / `test_picker_cold` | The cards in Home Assistant's own card picker. |
| `test_dashboard_mixin` | The panel's home screen: drawn from the stored copy first, then checked, with no request loop. |
| `test_panel_lang` | The language on a first open: Home Assistant's when the table has it, else English. |
| `test_user_language` | The language kept per Home Assistant user: it follows the user to every device, is never written before it is read, and two users never share one. |
| `test_backend` | The backend side of the cards: the module registration and the websocket commands. |
| `test_dashboard_db` | The dashboard payload: the expiry list, its icons and its exact counts. |
| `test_shop_dismiss_db` / `test_shop_dismiss_ws` | Taking an item off the shopping list without deleting it: the migration, the trigger, the schema, the handler and the caller. |
| `test_shopping_count` | The home screen's Shopping List count equals the list itself. |
| `test_manifest_categories` | `manifest.json` categories, against hassfest's rules. |

## When a suite fails

First decide whether the code or the test is wrong (CLAUDE.md, RULE 3a). In
this project the harness has been wrong at least as often as the code. Fix the
harness and run again before you touch working code. Never weaken an
assertion to make it pass.
