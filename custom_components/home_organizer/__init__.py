# -*- coding: utf-8 -*-
# Home Organizer for Home Assistant
# Copyright (C) 2026 Guy Azria
#
# This program is free software: you can redistribute it and/or modify it
# under the terms of the GNU General Public License as published by the Free
# Software Foundation, either version 3 of the License, or (at your option)
# any later version.
#
# This program is distributed in the hope that it will be useful, but WITHOUT
# ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
# FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public License for
# more details. <https://www.gnu.org/licenses/>.
#
# [ADDED v2026.12.27 | 2026-12-13] Purpose: Home Organizer cards for Home
#   Assistant dashboards. frontend/cards/ho-cards.js is registered with
#   add_extra_js_url so the six cards exist on every dashboard, and
#   home_organizer/subscribe_updates tells an open card that the database
#   changed - an event with no data, open to every logged-in user, because
#   Home Assistant lets only administrators subscribe to a custom event
#   and a card must refresh for everyone who can see it.
#
#   2026-12-15, same release: home_organizer/shopping_dismiss - the shopping
#   card's bin and its undo. It answers with the ids that really changed.
# [ADDED v2026.10.21 | 2026-10-21] Purpose: GET /api/home_organizer/phones
#   for HO_Mind_AI - the household's companion-app phones with their owners,
#   so the app fills in a phone's device id with one tap instead of the user
#   copying it out of a desktop browser's address bar. See phones.py.

import logging
from homeassistant.components import frontend
from . import storage
from .phones import HOPhonesView
import os
import time
import json
import re
import asyncio
import aiohttp
import shutil
import aiosqlite
import voluptuous as vol

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, ServiceCall, SupportsResponse, callback
from homeassistant.components import panel_custom, websocket_api
from homeassistant.components.http import StaticPathConfig, HomeAssistantView
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers import issue_registry as ir
import homeassistant.helpers.config_validation as cv
import homeassistant.util.dt as dt_util

from .const import (
    BARCODE_SOURCE_OFF_FACTS, BARCODE_SOURCE_UPCITEMDB,
    BARCODE_SOURCE_WEB, BARCODE_SOURCE_OPEN_LIBRARY, BARCODE_SOURCE_AI,
    BARCODE_SOURCE_TIMEOUT, BARCODE_LOOKUP_BUDGET,
    DOMAIN, CONF_API_KEY, CONF_DEBUG, IMG_DIR,
    CONF_STORAGE_METHOD, CONF_DELETE_ON_REMOVE, STORAGE_METHOD_WWW, STORAGE_METHOD_MEDIA,
    # [ADDED v2026.10.13] Where a media installation keeps its images.
    CONF_IMAGES_LOCATION,
    CONF_AI_PROVIDER, CONF_PROCESSING_MODE, MODE_LOCAL_ONLY, MODE_CLOUD_ONLY, MODE_HYBRID, PROVIDER_OPENAI, PROVIDER_GEMINI
)
from .database import (
    async_init_db, get_db_path, async_get_or_create_catalog_ids, to_alpha_id, async_get_view_data, async_add_item_db_safe,
    # [ADDED v2026.9.4 | STAGE 2] Receipt persistence helpers.
    async_find_receipt, async_count_receipt_items, async_insert_receipt,
    # [ADDED v2026.9.5 | STAGE 2] Receipt file storage + price history.
    # [MODIFIED v2026.9.9] Every page of a multi-image receipt is archived,
    # so the per-page helpers replace the single-file one here.
    async_store_receipt_pages, async_link_receipt_pages,
    # [ADDED v2026.9.17] A photo of a finished dish, for the cookbook.
    async_store_recipe_photo,
    async_delete_recipe_photo,
    async_list_receipts, async_get_receipt_pages, async_get_receipt_items,
    async_get_categories, async_check_ingredients,
    # [ADDED v2026.9.20] Redrawing one item's icon from the item card.
    async_get_item_naming, async_set_item_icon, async_folder_marker_id,
    # [ADDED v2026.9.22] What money was spent on, as a closed list.
    async_get_expense_categories, resolve_expense_category,
    async_get_dashboard_data,
    # [ADDED v2026.12.27] Off the shopping list without buying or deleting.
    async_set_shopping_dismissed,
    # [ADDED v2026.9.27] Boxes. The path helpers come with it: a box filed
    # under a mistyped room is a box nobody finds again, so the path is
    # normalised and repaired exactly as the add_item service does it.
    async_create_box, async_normalize_zone_path, async_repair_path_against_db,
    async_get_barcode_sources, async_set_barcode_sources,
    # [ADDED v2026.10.7] The locations wizard.
    async_get_home_profile, async_set_home_profile,
    async_location_tree, async_scan_location_issues, async_set_shelf_life,
    normalize_barcode, is_portable_barcode, is_gtin,
    # Private by name, shared by necessity: the wizard compares a stored
    # level against a plain name, and the prefix stripping must be the
    # same rule the rest of the integration uses (RULE 33d).
    _clean_level,
    name_matches_query,
    # [ADDED v2026.10.13] Records that the one-time /media step has run,
    # and which folder holds the images.
    async_set_setting, async_get_setting,
    # [ADDED v2026.10.13] Moves the receipts onto a network folder.
    async_move_receipt_files,
)
from .services import register_services
from .ai_logic import (
    safe_smart_router,
    # Forces LOCAL routing. The barcode AI source uses it for hybrid's second
    # attempt, exactly as the router uses it after a cloud failure.
    FallbackMockEntry,
    safe_universal_agent_loop,
)
from .reminders_scheduler import async_register_startup_restore
# [ADDED v2026.9.17] The module itself, for async_speak_to_user. Importing the
# module rather than adding a second `from ... import` keeps one obvious place
# to look when asking what this file uses from the scheduler.
from . import reminders_scheduler
from . import recipes_db
# [ADDED v2026.9.17] Recipe-edit confirmation: the pending-proposal store and
# the cooking state the chat is bound to.
from . import recipe_edits
from .ai_core import state_manager
# [ADDED v2026.9.20] Answering an offered timer goes through the same
# function the chat and voice paths use.
from .agents import cooking_agent
# [ADDED v2026.9.17] Reads a model's JSON reply, code fence and all.
from .ai_core.json_utils import safe_parse_json
# [ADDED v2026.9.17] One gate for every emblem that reaches the database.
from .emblem_sanitizer import sanitize_emblem_svg
from .prompt_core import get_intent_resolve_prompt, get_icon_draw_prompt
# [ADDED v2026.9.20] The same validator the inventory agent's drawings go
# through. A spec from the Change Icon button is no more trusted than one
# that arrives with an add_item call.
from .ai_core.draw_spec import validate_icon_spec
from .prompt_inventory import (
    get_barcode_prompt, get_barcode_identify_prompt, get_invoice_prompt,
)
# [ADDED v2026.9.22] Straight from the agent module, not through
# prompt_inventory: that file says in its own header that it is a
# compatibility shim for two legacy imports and that no new logic belongs
# there. This prompt has no legacy caller to be compatible with.
# Private by name, shared by necessity: one loader for translations.csv and
# one slug rule. A second copy of either would drift from the panel's, and
# then a label would map back to nothing (RULE 33d).
from .agents.shopping_agent import _load_translations, _slug
from .agents.inventory_agent import (
    get_reconcile_prompt,
    # Private by name, shared by necessity: it is the one place that decides
    # whether a string is shaped like a catalog id, and the scan needs the
    # same answer the agent paths already get.
    _agent_looks_like_id,
)

_LOGGER = logging.getLogger(__name__)

CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)

WS_GET_DATA = "home_organizer/get_data"
WS_GET_ALL_ITEMS = "home_organizer/get_all_items" 
WS_AI_CHAT = "home_organizer/ai_chat" 
# [ADDED v2026.9.27] Creating a box ANSWERS with its id.
#
# A service call returns nothing, so a panel that created a box through one
# would have to guess which row it had just made in order to fill it. This is
# a websocket command for that reason alone; the add_box service stays, for
# voice and automations, where nothing needs the id back.
WS_CREATE_BOX = "home_organizer/create_box"

# [ADDED v2026.9.12] Backing command for the receipts table.
WS_LIST_RECEIPTS = "home_organizer/list_receipts"
# [ADDED v2026.10.9] Cookbook UI.
WS_RECIPES = "home_organizer/recipes"
WS_LOOKUP_BARCODE = "home_organizer/lookup_barcode"
# [ADDED v2026.10.5] Read and write the barcode source order.
WS_BARCODE_SOURCES = "home_organizer/barcode_sources"
WS_LOCATIONS_WIZARD = "home_organizer/locations_wizard"
WS_SAVE_AVATAR = "home_organizer/save_avatar"
# [ADDED v2026.9.20] Draw one item an icon, on request from its card.
WS_DRAW_ICON = "home_organizer/draw_item_icon"
# [ADDED v2026.9.22] Everything the home dashboard shows, in one call.
WS_DASHBOARD = "home_organizer/dashboard"
# [ADDED v2026.12.27] The dashboard cards: "the database changed", and the
# module that defines them.
WS_SUBSCRIBE_UPDATES = "home_organizer/subscribe_updates"
# [ADDED v2026.12.27] The shopping card's bin and its undo. A command, not a
# service, because the card has to know which items really left the list.
WS_SHOPPING_DISMISS = "home_organizer/shopping_dismiss"
# The most ids one request may name. A shopping list longer than this is
# not one anybody clears with a tap; the card never sends more.
SHOPPING_DISMISS_MAX = 500
CARDS_MODULE = "cards/ho-cards.js"
DB_UPDATE_EVENT = "home_organizer_db_update"

STATIC_PATH_URL = "/home_organizer_static"
ACTIVE_SESSIONS = {}


def _absorb_applied_edit(user_id, recipe_id, outcome):
    """Put an applied change into the assistant's own copy of the recipe.

    [ADDED v2026.9.20] Two edits in a row used to undo each other.

    Approving a change writes it to the DATABASE, and the panel re-reads the
    page, so the user sees it land. The agent's cooking state was left alone -
    and the binding is only rebuilt when the panel names a DIFFERENT recipe,
    which it does not, because the user is still on the same page. So the next
    proposal was built from the recipe as it stood BEFORE the first change:
    adding anchovies and then changing the oil gave back a recipe with more
    oil and no anchovies.

    This is the missing half of async_apply. It cannot live there - recipe_edits
    knows nothing about chat sessions - so it lives here, and both places that
    apply an edit call it, so the two cannot drift apart (RULE 33d).

    What it does NOT do is move a cook who is walking through the recipe: the
    step they are standing on is kept, clamped to the new length if the change
    made the recipe shorter.
    """
    if not user_id or not recipe_id or not outcome:
        return
    session_key = f"web_session_{user_id}"
    session = ACTIVE_SESSIONS.get(session_key)
    if not session:
        return
    state = state_manager.read_state(
        session, state_manager.COOKING_STATE_KEY) or {}
    # Only the recipe that was actually edited. A session pointing somewhere
    # else must not be quietly rewritten (RULE 31).
    if str(state.get("recipe_id") or "") != str(recipe_id):
        return

    new_steps = outcome.get("steps") or []
    new_ingredients = outcome.get("ingredients") or []
    # [ADDED v2026.9.20] A rewrite in another language moves the title and the
    # language too, and the assistant builds its next proposal from these.
    if outcome.get("name"):
        state["recipe_title"] = outcome["name"]
    if outcome.get("language"):
        state["language"] = outcome["language"]
    if new_ingredients:
        state["ingredients"] = new_ingredients
    if new_steps:
        state["reference_steps"] = new_steps
        if state.get("steps"):
            # A walkthrough is running. Follow the new text, but keep the
            # cook's place rather than sending them back to step 1.
            state["steps"] = new_steps
            state["current_idx"] = min(
                int(state.get("current_idx") or 0), len(new_steps) - 1)
    state_manager.write_state(
        session, state_manager.COOKING_STATE_KEY, state)
    _LOGGER.info(
        "[HO-EDIT] Assistant's copy of recipe %s updated: %d ingredients, "
        "%d steps", recipe_id, len(new_ingredients), len(new_steps),
    )

# [MODIFIED v2026.8.28] The local copies of FallbackMockEntry,
# safe_smart_router and safe_universal_agent_loop that used to live here have
# been removed and replaced with the canonical implementations from ai_core.
# Keeping a second copy meant fixes applied to ai_core/router.py did not reach
# this file: in particular the API-key scrubbing on the exception log line was
# applied to the canonical router while this duplicate still logged the raw
# exception string. The duplicate also took an extra leading `mode` argument
# that the canonical version derives from the config entry itself.

# [ADDED v2026.9.24 | 2026-09-24] Purpose: A receipt or a barcode sent by the
# companion app, scanned here rather than in a browser.
#
# WHY THIS EXISTS.
# ext_camera_upload does not scan anything. It fires ho_ext_camera_event and
# the PANEL does the work, so a photo sent while no browser had the panel open
# was answered with 200 OK and then silently dropped - the app could not even
# tell. This endpoint runs the same handler the panel triggers and answers with
# what actually happened.
#
# ext_camera_upload is deliberately left exactly as it is: the panel-driven
# flow that works today does not change.
class _CapturedConnection:
    """Stands in for a websocket connection and keeps the reply.

    The two handlers only ever call send_result and read .user, so this is the
    whole surface. Nothing is sent anywhere - the reply is read back by the
    view and returned as the HTTP response.
    """

    def __init__(self, user=None):
        self.user = user
        self.result = None

    def send_result(self, _msg_id, result):
        self.result = result

    def send_error(self, _msg_id, code, message):
        self.result = {"error": message}


class HOAppScanView(HomeAssistantView):
    url = "/api/home_organizer/app_scan"
    name = "api:home_organizer:app_scan"
    requires_auth = True

    def __init__(self, hass):
        self.hass = hass

    async def post(self, request):
        try:
            data = await request.json()
        except Exception:
            return self.json({"status": "error", "message": "Body is not JSON"},
                             status_code=400)

        kind = str(data.get("kind") or "").strip().lower()
        language = data.get("language") or self.hass.config.language
        # Home Assistant has already authenticated the request; this is who it
        # was, passed through so the handler sees the same user the panel would.
        user = request.get("hass_user")
        conn = _CapturedConnection(user)

        if kind == "receipt":
            image_data = data.get("image_data")
            if not image_data:
                return self.json(
                    {"status": "error", "message": "No image_data provided"},
                    status_code=400)
            # The same message shape the panel sends. An empty message is what
            # routes it down the receipt path rather than the garment one.
            await _async_ai_chat(self.hass, conn, {
                "id": 0,
                "message": "",
                "image_data": image_data,
                "mime_type": data.get("mime_type") or "image/jpeg",
                "language": language,
            })

        elif kind == "barcode":
            barcode = str(data.get("barcode") or "").strip()
            if not barcode:
                return self.json(
                    {"status": "error", "message": "No barcode provided"},
                    status_code=400)
            await _async_lookup_barcode(self.hass, conn, {
                "id": 0,
                "barcode": barcode,
                "language": language,
            })

        elif kind == "resolve_barcode":
            # [ADDED v2026.9.26] Step two of the barcode flow, and the reason
            # step one alone accomplished nothing: the lookup only SUGGESTS a
            # name. This is what actually creates the item, in the pending state
            # the Review tab is for, and it is the same message the panel sends
            # once the user has confirmed the name. No new logic - the handler
            # already knows this prefix.
            barcode = str(data.get("barcode") or "").strip()
            name = str(data.get("name") or "").strip()
            if not barcode or not name:
                return self.json(
                    {"status": "error",
                     "message": "barcode and name are both required"},
                    status_code=400)
            await _async_ai_chat(self.hass, conn, {
                "id": 0,
                "message": f"RESOLVE_BARCODE:{barcode}-{name}",
                "language": language,
            })

        else:
            return self.json(
                {"status": "error",
                 "message": "kind must be receipt, barcode or resolve_barcode"},
                status_code=400)

        if conn.result is None:
            # The handler returned without replying. Reported as a failure
            # rather than as an empty success, because the caller has no other
            # way to find out (RULE 10).
            return self.json(
                {"status": "error", "message": "Scan produced no result"},
                status_code=502)

        # [MODIFIED v2026.9.26] A handler that answered with an error is not a
        # success. Every reply used to come back as 200 "success", so the app
        # announced that a receipt was waiting in the Review tab when the model
        # had failed - or when the receipt was a duplicate and nothing had been
        # saved at all (RULE 10).
        if isinstance(conn.result, dict) and conn.result.get("error"):
            return self.json(
                {"status": "error",
                 "message": str(conn.result.get("error")),
                 "result": conn.result},
                status_code=502)

        # Anything else really did happen, but WHAT happened is the handler's
        # to say: it may have stored a receipt, refused a duplicate, or failed
        # to read the document. Its own wording is passed through untouched
        # rather than replaced with a cheerful guess.
        return self.json({"status": "success", "result": conn.result})

class HOCameraUploadView(HomeAssistantView):
    url = "/api/home_organizer/ext_camera_upload"
    name = "api:home_organizer:ext_camera_upload"
    requires_auth = True 

    def __init__(self, hass):
        self.hass = hass

    async def post(self, request):
        try:
            data = await request.json()
            image_data = data.get("image_data") 
            barcode_data = data.get("barcode_data") 
            context = data.get("context", "chat")
            apply_ai_bg = data.get("apply_ai_bg", False)
            
            if image_data or barcode_data:
                self.hass.bus.async_fire("ho_ext_camera_event", {
                    "image_data": image_data,
                    "barcode_data": barcode_data,
                    "context": context,
                    "apply_ai_bg": apply_ai_bg
                })
                return self.json({"status": "success", "message": "Data received and broadcasted to UI."})
            
            return self.json({"status": "error", "message": "No data provided"}, status_code=400)
        except Exception as e:
            _LOGGER.error(f"External camera upload failed: {e}")
            return self.json({"status": "error", "message": str(e)}, status_code=500)

# [ADDED v2026.9.17] The browser URL for a stored recipe photo.
#
# The row holds a bare filename; the prefix depends on whether the user chose
# www or media storage, which only the integration's config knows. Built here
# rather than in the panel for the same reason every other screen does it
# here: the panel must not have to know where files live.
def _recipe_image_url(hass, filename):
    if not filename:
        return None
    prefix = hass.data.get(DOMAIN, {}).get("config", {}).get(
        "url_prefix", f"/local/{IMG_DIR}")
    return f"{prefix}/{filename}"


@websocket_api.async_response
async def websocket_get_data(hass, connection, msg):
    path = msg.get("path", [])
    query = msg.get("search_query", "")
    date_filter = msg.get("date_filter", "All")
    is_shopping = msg.get("shopping_mode", False)
    boxes_only = msg.get("boxes_only", False)
    data = await async_get_view_data(hass, path, query, date_filter, is_shopping,
                                     boxes_only=boxes_only)
    # [ADDED v2026.10.13] The images' URL prefix, for the one screen that
    # builds an image address itself - the Stylist's photo. It is /local/...
    # only when www was chosen; with /media it is a route of its own, and a
    # hard-coded /local/ shows a broken picture.
    if isinstance(data, dict):
        data["img_url_prefix"] = hass.data.get(DOMAIN, {}).get(
            "config", {}).get("url_prefix", f"/local/{IMG_DIR}")
    connection.send_result(msg["id"], data)

@websocket_api.async_response
async def websocket_get_all_items(hass, connection, msg):
    try:
        db_path = get_db_path(hass)
        url_prefix = hass.data.get(DOMAIN, {}).get("config", {}).get("url_prefix", f"/local/{IMG_DIR}")
        results = []

        async with aiosqlite.connect(db_path, timeout=10.0) as db:
            async with db.execute("SELECT * FROM items WHERE type='item'") as cursor:
                col_names = [description[0] for description in cursor.description]
                for r in await cursor.fetchall():
                    r_dict = dict(zip(col_names, r, strict=False))
                    img = None
                    raw_path = r_dict.get('image_path')
                    if raw_path:
                        if raw_path.startswith("ICON_LIB"): 
                            img = raw_path
                        else: 
                            img = f"{url_prefix}/{raw_path}?v={int(time.time())}"

                    fp = [r_dict.get(f"level_{i}") for i in range(1, 11) if r_dict.get(f"level_{i}")]

                    results.append({
                        # [ADDED v2026.10.8] The fields this builder - the
                        # sixth of six - was the only one missing. The
                        # category drill-down shows a price and an expiry
                        # date on every line, and the catalogue-id search
                        # already fed these same rows to createItemRow, so
                        # both were drawing from a row that did not carry
                        # them (RULE 33a.6).
                        #
                        # icon_spec with them: an icon the assistant DREW
                        # lives in its own column, and a list built without
                        # it falls back to the default picture.
                        "icon_spec": r_dict.get("icon_spec"),
                        "expiry_date": r_dict.get("expiry_date"),
                        "warranty_end_date": r_dict.get("warranty_end_date"),
                        "purchase_price": r_dict.get("purchase_price"),
                        "quantity_purchased": r_dict.get("quantity_purchased"),
                        "receipt_id": r_dict.get("receipt_id"),
                        "id": r_dict['id'],
                        "name": r_dict['name'],
                        "qty": r_dict['quantity'],
                        "order_qty": r_dict.get('order_qty') or 1,
                        "date": r_dict.get('item_date', ''),
                        "img": img,
                        "location": " > ".join(fp),
                        "level_1": r_dict.get('level_1', ''),
                        "level_2": r_dict.get('level_2', ''),
                        "level_3": r_dict.get('level_3', ''),
                        "category": r_dict.get('category', ''),
                        "sub_category": r_dict.get('sub_category', ''),
                        "unit": r_dict.get('unit', ''),
                        "unit_value": r_dict.get('unit_value', ''),
                        "barcode": r_dict.get('barcode', '0'),
                        # [ADDED v2026.9.27] The SIXTH row builder. The box
                        # picker reads this list, and without box_id it could
                        # not show which items are already in a box.
                        "box_id": r_dict.get("box_id"),
                        "owner": r_dict.get("owner", ""),
                        "season": r_dict.get("season", ""),
                        "dress_code": r_dict.get("dress_code", ""),
                        "clothing_status": r_dict.get("clothing_status", "Clean"),
                        "measurements": r_dict.get("measurements", "")
                    })
        connection.send_result(msg["id"], results)
    except Exception as e:
        _LOGGER.error(f"websocket_get_all_items error: {e}")

# [MODIFIED v2026.9.24 | 2026-09-24] Purpose: Same treatment as _async_ai_chat
# and for the same reason. THE LOOKUP ITSELF IS UNTOUCHED: it still reads
# barcode_history, still asks the model only when there is no history, and
# still returns a suggestion rather than creating anything.
# [ADDED v2026.10.5] The external product databases, one function each.
#
# A source that cannot ANSWER raises this. It is not the same as a source
# that answered "no such product", and the two must not be reported alike:
# one is a fault the user can act on, the other is an obscure product.
class _SourceUnavailable(Exception):
    """The source could not be asked, or refused to answer."""


class _BarcodeCtx:
    """Everything a source may need, so they all take the same arguments.

    Four of the five need only the http session; the AI source needs hass and
    the config entry. The alternative was a branch on the source name inside
    the loop, and this project has twice shipped a defect from a call site
    whose arguments did not match the signature (RULE 33a.3).
    """

    __slots__ = ("hass", "entry", "session")

    def __init__(self, hass, entry, session):
        self.hass = hass
        self.entry = entry
        self.session = session


# They were three inline blocks in a hardcoded `if not external_hint:` chain,
# so the order could not be changed and a source could not be turned off. Each
# is now a named function that returns a product name or "", and the order
# comes from the options.
#
# Every one gets a timeout. None of them had one: session.get() with no
# timeout waits as long as the other end wants, and a scan is interactive.
#
# Every failure is logged at debug with the source named. They were wrapped in
# bare `except Exception: pass`, so a source that was down looked exactly like
# a product nobody has heard of (RULE 2).
def _off_lang(lang_code):
    """A language tag safe to put in a url. Anything odd becomes "en"."""
    tag = str(lang_code or "").strip().lower()[:2]
    return tag if tag.isalpha() and len(tag) == 2 else "en"


async def _barcode_src_off_facts(ctx, barcode, lang_code):
    """The Open*Facts family. A wiki, so what comes back is user-written.

    [MODIFIED v2026.10.6] The v0 url this used is FOOD ONLY: it answered 404
    for every general product, cosmetic and pet food, which is why a tin of
    beans was recognised and a bottle of shampoo was not. The v2 endpoint
    with product_type=all redirects to whichever Open*Facts database holds
    the code, so one request now covers food, general products, beauty and
    pet food.

    fields= keeps the reply small. The full record is hundreds of kilobytes,
    and this runs while the user stands there holding the packet.

    A 404 here means "not in the database" and is NOT a fault - the endpoint
    answers 404 with status 0 for an unknown barcode. Warning about those
    would warn on every obscure product.
    """
    lang = _off_lang(lang_code)
    url = (f"https://world.openfoodfacts.org/api/v2/product/{barcode}.json"
           f"?product_type=all"
           f"&fields=code,product_name,product_name_{lang},generic_name")
    async with ctx.session.get(
        url, allow_redirects=True,
        timeout=aiohttp.ClientTimeout(total=BARCODE_SOURCE_TIMEOUT)
    ) as resp:
        if resp.status == 404:
            # Measured: the unified endpoint answers 404 with
            # status 0 for a code it does not hold. The body is not
            # read, so an error page on this path cannot look like a
            # source fault.
            return ""
        if resp.status != 200:
            raise _SourceUnavailable(f"HTTP {resp.status}")
        data = await resp.json()
        product = data.get("product") or {}
        return (product.get(f"product_name_{lang}")
                or product.get("product_name")
                or product.get("generic_name") or "")


async def _barcode_src_upcitemdb(ctx, barcode, lang_code):
    """UPCitemdb's trial endpoint. 100 lookups a day, and it says so.

    [MODIFIED v2026.10.6] A non-200 used to return "", so being out of quota
    was indistinguishable from a product nobody has heard of. Measured: the
    trial endpoint sends X-RateLimit-Limit: 100 and answers 429 with
    {"code": "TOO_FAST"} once spent. This is the source most likely to know a
    GENERAL product, so being quietly switched off by a quota is exactly the
    failure the user must be told about (RULE 2, RULE 10).

    400 is left as "not found": it means this service will not accept the
    code, which the user cannot act on.
    """
    url = f"https://api.upcitemdb.com/prod/trial/lookup?upc={barcode}"
    async with ctx.session.get(
        url, timeout=aiohttp.ClientTimeout(total=BARCODE_SOURCE_TIMEOUT)
    ) as resp:
        if resp.status == 429:
            raise _SourceUnavailable(
                "rate limited - the free endpoint allows 100 lookups a day")
        if resp.status == 400:
            return ""
        if resp.status != 200:
            raise _SourceUnavailable(f"HTTP {resp.status}")
        data = await resp.json()
        items = data.get("items") or []
        return items[0].get("title", "") if items else ""


async def _barcode_src_web(ctx, barcode, lang_code):
    """A search results page, scraped.

    Not a product database: it returns whatever the first snippet says, which
    may be a shop listing or a forum post. Last by default for that reason,
    and the one most worth turning off.
    """
    url = f"https://html.duckduckgo.com/html/?q={barcode}"
    headers = {"User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")}
    async with ctx.session.get(
        url, headers=headers,
        timeout=aiohttp.ClientTimeout(total=BARCODE_SOURCE_TIMEOUT)
    ) as resp:
        if resp.status != 200:
            # [MODIFIED v2026.10.6] A blocked scrape is a failure, not an
            # answer. This one is rate-limited and served a captcha often
            # enough that it has to be visible.
            raise _SourceUnavailable(f"HTTP {resp.status}")
        html = await resp.text()
        match = re.search(r'<a class="result__snippet[^>]*>(.*?)</a>',
                          html, re.IGNORECASE | re.DOTALL)
        return re.sub(r'<[^>]+>', '', match.group(1)).strip() if match else ""


# [ADDED v2026.10.6] Books, which no product database carries.
#
# A book barcode IS its ISBN-13, and every one begins 978 or 979. The gate
# returns before a request is made, so this source costs nothing at all on
# the scans it cannot help with - which is why it can sit in the chain
# without lengthening an ordinary shop.
#
# Open Library answers an unknown ISBN with an empty object, so there is no
# not-found status to interpret.
async def _barcode_src_open_library(ctx, barcode, lang_code):
    """Open Library, for a 978/979 barcode. Keyless."""
    if not str(barcode).startswith(("978", "979")):
        return ""
    url = ("https://openlibrary.org/api/books"
           f"?bibkeys=ISBN:{barcode}&format=json&jscmd=data")
    async with ctx.session.get(
        url, timeout=aiohttp.ClientTimeout(total=BARCODE_SOURCE_TIMEOUT)
    ) as resp:
        if resp.status != 200:
            raise _SourceUnavailable(f"HTTP {resp.status}")
        data = await resp.json()
    record = (data or {}).get(f"ISBN:{barcode}") or {}
    title = str(record.get("title") or "").strip()
    if not title:
        return ""
    # The author belongs in the name: two books share a title far more often
    # than two tins of beans share a label.
    authors = [str(a.get("name") or "").strip()
               for a in (record.get("authors") or [])]
    authors = [a for a in authors if a]
    return f"{title} - {authors[0]}" if authors else title


def _ai_product_name(text):
    """The product name out of an identify reply, or "" for UNKNOWN.

    Models answer with JSON however plainly the prompt asks for one line, so
    the reply goes through the same parser the rest of this integration uses
    rather than a second one (RULE 33d).
    """
    # Strip code fences BEFORE anything else. A model that answers
    # with a fenced plain-text UNKNOWN is saying it does not know,
    # and leaving the fence on turned that into a product name.
    raw = re.sub(r"```[a-zA-Z]*", " ", str(text or "")).strip()
    parsed = safe_parse_json(raw)
    if isinstance(parsed, dict):
        raw = str(parsed.get("name") or parsed.get("product") or "")
    line = " ".join(raw.split()).strip("\"'").strip()
    if not line or line.upper().startswith("UNKNOWN"):
        return ""
    return line


# [ADDED v2026.10.6] The model the user already configured, as a source.
#
# It is asked ONE question - what is this barcode - rather than being asked
# to recognise, translate, categorise and pick an icon in the same breath,
# which is what the formatting prompt at the end of the lookup does.
#
# HYBRID TRIES BOTH ROUTES, which is the point. async_smart_router sends a
# prompt containing "retail product database" to the cloud in hybrid mode,
# and FallbackMockEntry then forces the local model for a second attempt.
# safe_smart_router's own fallback could not do this: it triggers on a cloud
# FAILURE, and a cloud model answering "UNKNOWN" has not failed.
#
# What comes back is untrusted and may be invented, which is why UNKNOWN is
# an explicit answer, why this source is last by default, and why the caller
# introduces its answer to the next prompt as the model's own recollection
# rather than as a database record (RULE 11, RULE 2).
async def _barcode_src_ai(ctx, barcode, lang_code):
    """Ask the configured model what the barcode is."""
    entry = ctx.entry
    if entry is None:
        return ""
    mode = (entry.options.get(CONF_PROCESSING_MODE)
            or entry.data.get(CONF_PROCESSING_MODE)
            or MODE_HYBRID)
    api_key = (entry.options.get(CONF_API_KEY)
               or entry.data.get(CONF_API_KEY) or "")
    if mode == MODE_CLOUD_ONLY and not api_key:
        # Cloud-only with no key: there is nothing to ask. Not a fault, and
        # saying so on every scan would be noise.
        return ""

    prompt = get_barcode_identify_prompt(barcode)
    attempts = [(entry, "configured route")]
    if mode == MODE_HYBRID:
        attempts.append((FallbackMockEntry(entry), "local model"))

    failures = []
    for attempt_entry, what in attempts:
        text, err = await safe_smart_router(ctx.hass, attempt_entry, prompt)
        if err:
            # Already scrubbed of credentials by safe_smart_router (RULE 14).
            failures.append(f"{what}: {str(err)[:120]}")
            continue
        name = _ai_product_name(text)
        if name:
            _LOGGER.debug("[HO-BARCODE] the %s named %s.", what, barcode)
            return name
    if failures and len(failures) == len(attempts):
        raise _SourceUnavailable("; ".join(failures))
    return ""


_BARCODE_SRC_FUNCS = {
    BARCODE_SOURCE_OFF_FACTS: _barcode_src_off_facts,
    BARCODE_SOURCE_UPCITEMDB: _barcode_src_upcitemdb,
    BARCODE_SOURCE_WEB: _barcode_src_web,
    BARCODE_SOURCE_OPEN_LIBRARY: _barcode_src_open_library,
    BARCODE_SOURCE_AI: _barcode_src_ai,
}


async def _barcode_source_order(hass):
    """The sources to ask, in the user's order, once each.

    [MODIFIED v2026.10.5] Read from app_settings rather than from the config
    entry. The entry has an update listener that reloads the whole
    integration, so a sheet the user ticks checkboxes on could not write
    there.

    A source switched off drops out. async_get_barcode_sources has already
    repaired the stored list, so every name here is a real one.
    """
    rows = await async_get_barcode_sources(hass)
    return [r["name"] for r in rows
            if r.get("enabled") and r["name"] in _BARCODE_SRC_FUNCS]


def _clean_external_hint(text):
    """One line, capped. This is a product name, not a paragraph.

    Open Food Facts is a wiki - anyone can edit a product name - and the hint
    goes into the prompt under "YOU MUST USE THIS EXACT PRODUCT", which hands
    untrusted content an instruction's authority (RULE 11). Flattening it
    leaves no newline to start a second instruction on, and the cap leaves no
    room for one.
    """
    flat = " ".join(str(text or "").split())
    return flat[:120]


async def _async_external_product_name(hass, entry, session, barcode,
                                      lang_code):
    """The first source that answers, and which one it was.

    [MODIFIED v2026.10.5] A source that could not be ASKED is now reported
    differently from one that answered "no such product", and at a level the
    user actually has switched on.

    Both used to end as the same _LOGGER.debug line. When the per-source
    timeout cut all three off, the model was handed the "If unknown, just
    return 'Unknown Product'" branch and nothing in the log at default level
    said why - so a network problem was indistinguishable from a shop full of
    products nobody has ever heard of (RULE 2, RULE 10).
    """
    ctx = _BarcodeCtx(hass, entry, session)
    broke = []
    started = time.monotonic()
    order = await _barcode_source_order(hass)
    for position, name in enumerate(order):
        # [ADDED v2026.10.6] Checked BEFORE the request, so the ceiling is the
        # budget plus one source's timeout however many sources are enabled.
        # Without this, every source added multiplied the worst case.
        if time.monotonic() - started >= BARCODE_LOOKUP_BUDGET:
            skipped = ", ".join(order[position:])
            broke.append(
                f"the {BARCODE_LOOKUP_BUDGET}s budget ran out before "
                f"{skipped} could be asked")
            break
        try:
            hint = _clean_external_hint(
                await _BARCODE_SRC_FUNCS[name](ctx, barcode, lang_code))
        except asyncio.TimeoutError:
            broke.append("%s timed out after %ss"
                         % (name, BARCODE_SOURCE_TIMEOUT))
            continue
        except Exception as err:
            # str(err) on an aiohttp error carries the url, which holds the
            # barcode and no credential. Capped so a long server message
            # cannot fill the log (RULE 14).
            broke.append("%s failed: %s" % (name, str(err)[:160]))
            continue
        if hint:
            _LOGGER.info("[HO-BARCODE] %s answered for %s.", name, barcode)
            return hint, name
    if broke:
        _LOGGER.warning(
            "[HO-BARCODE] No source could be reached for %s, so the model was "
            "asked to guess the product instead. This is a network or timeout "
            "problem, not an unknown product: %s.",
            barcode, "; ".join(broke))
    else:
        _LOGGER.info(
            "[HO-BARCODE] No source had %s; the model will be asked to guess.",
            barcode)
    return "", ""


# [ADDED v2026.10.7] The locations wizard.
#
# One command, five actions, because the wizard is one screen flow and five
# registrations would be five schemas to keep in step (RULE 33a.2).
#
# NOTHING HERE CREATES OR RENAMES A LOCATION. add_item with item_type=folder
# is how the panel has always made one, and handle_update_item_details is how
# it renames one - both are called through hass.services.async_call, so there
# stays exactly one of each in the integration (RULE 33d). What this adds is
# the plan: work out which paths are missing, and ask for those.
#
# APPLY IS ADDITIVE AND IDEMPOTENT (RULE 5, RULE 6). A path that exists is
# skipped, never recreated - add_item does not check, so calling it twice
# would make two folder markers for one shelf. Nothing is ever deleted: a
# tick removed from the profile means the wizard stops proposing it, not that
# the location goes, because items may be living in it.
def _wiz_room_path(floor_label, room_name):
    """level_1 for a room: '[floor] room', the shape already in use."""
    room = str(room_name or "").strip()
    floor = str(floor_label or "").strip()
    if not room:
        return ""
    return "[%s] %s" % (floor, room) if floor else room


def _wiz_spot_name(index, spot_name):
    """level_3 with the order marker every spot should carry."""
    name = str(spot_name or "").strip()
    if not name:
        return ""
    if "ORDER_MARKER" in name:
        return name
    return "[ORDER_MARKER_%03d] %s" % ((index + 1) * 10, name)


def _wiz_plan(profile):
    """Every path the profile asks for, parents before children.

    Returns a list of {kind, path, name, icon_key, shelf_life}. The caller
    skips the ones that already exist; this function only says what is
    wanted, which is what makes the diff reviewable before anything is
    written.
    """
    plan = []
    for floor in profile.get("floors") or []:
        if not isinstance(floor, dict):
            continue
        label = str(floor.get("label") or "").strip()
        if label:
            plan.append({"kind": "zone", "path": [], "name": label,
                         "icon_key": "", "shelf_life": 0})
        for room in floor.get("rooms") or []:
            if not isinstance(room, dict):
                continue
            l1 = _wiz_room_path(label, room.get("name"))
            if not l1:
                continue
            plan.append({"kind": "room", "path": [], "name": l1,
                         "icon_key": str(room.get("icon_key") or ""),
                         "shelf_life": 0})
            for unit in room.get("furniture") or []:
                if not isinstance(unit, dict):
                    continue
                l2 = str(unit.get("name") or "").strip()
                if not l2:
                    continue
                plan.append({"kind": "unit", "path": [l1], "name": l2,
                             "icon_key": str(unit.get("icon_key") or ""),
                             "shelf_life": 0})
                for i, spot in enumerate(unit.get("children") or []):
                    if isinstance(spot, dict):
                        spot_name = spot.get("name")
                        days = spot.get("shelf_life") or 0
                    else:
                        spot_name, days = spot, 0
                    l3 = _wiz_spot_name(i, spot_name)
                    if not l3:
                        continue
                    plan.append({"kind": "spot", "path": [l1, l2],
                                 "name": l3, "icon_key": "",
                                 "shelf_life": days})
    return plan


def _wiz_exists(tree, kind, path, name):
    """Is this path already in the tree, ignoring the order prefix?"""
    def same(a, b):
        return _clean_level(a).strip() == _clean_level(b).strip()

    if kind == "zone":
        return any(
            str(k or "").startswith("ZONE_MARKER")
            and same(re.sub(r"^ZONE_MARKER_(\d+_)?", "", str(k)), name)
            for k in tree
        )
    if kind == "room":
        return any(same(k, name) for k in tree)
    rooms = next((v for k, v in tree.items() if same(k, path[0])), None)
    if rooms is None:
        return False
    if kind == "unit":
        return any(same(k, name) for k in rooms)
    spots = next((v for k, v in rooms.items() if same(k, path[1])), None)
    return bool(spots) and any(same(sp, name) for sp in spots)


@websocket_api.async_response
async def websocket_locations_wizard(hass, connection, msg):
    """Read, save, apply, and tidy. The wizard's only way in.

    IT CREATES NOTHING ITSELF. add_item with item_type=folder is how the
    panel has always made a folder and handle_update_item_details is how it
    renames one, both called through hass.services.async_call - so there
    stays exactly one creation path and one rename path in the integration
    (RULE 33d). What this adds is the plan: which paths are missing, and ask
    for those.

    THE SHAPE IT PRODUCES is the one a real database already had -
    level_1 '[Floor 1] Kitchen', level_2 'Fridge', level_3
    '[ORDER_MARKER_020] Top shelf'. The floor is a PREFIX on the room, not a
    level; see the header of pages/view-wizard.js for why.

    APPLY IS ADDITIVE AND IDEMPOTENT. A path that exists is skipped, because
    add_item does not check and a second call would make two folder markers
    for one shelf. Nothing is ever deleted: a tick removed from the profile
    means the wizard stops proposing it, not that the location goes - items
    may be living in it (RULE 5, RULE 6). A service that raises is reported
    in "failed" and never in "created" (RULE 2, RULE 10).
    """
    action = msg.get("action") or "get"

    if action == "get":
        profile = await async_get_home_profile(hass)
        tree = await async_location_tree(hass)
        connection.send_result(msg["id"], {
            "profile": profile,
            "tree": tree,
            # The cleanup screen is shown only once the wizard has been
            # applied before: on a first run there is nothing to tidy.
            "applied_before": bool(profile.get("applied_at")),
        })
        return

    if action == "save":
        ok = await async_set_home_profile(hass, msg.get("profile") or {})
        connection.send_result(msg["id"], {"saved": bool(ok)})
        return

    if action == "scan_cleanup":
        connection.send_result(msg["id"], {
            "issues": await async_scan_location_issues(hass)})
        return

    if action == "apply":
        profile = msg.get("profile")
        if not isinstance(profile, dict):
            connection.send_result(msg["id"], {
                "applied": False, "error_key": "wiz_bad_profile"})
            return

        tree = await async_location_tree(hass)
        plan = _wiz_plan(profile)
        created, skipped, failed, seeded = [], [], [], 0

        for step in plan:
            if _wiz_exists(tree, step["kind"], step["path"], step["name"]):
                skipped.append(step["name"])
                continue
            # A zone is created the way the panel creates one, marker and all.
            if step["kind"] == "zone":
                payload = {
                    "item_name": "ZONE_MARKER_999_%s" % step["name"],
                    "item_type": "folder", "zone": step["name"],
                    "current_path": [],
                }
            else:
                payload = {"item_name": step["name"], "item_type": "folder",
                           "current_path": list(step["path"])}
            try:
                await hass.services.async_call(
                    DOMAIN, "add_item", payload, blocking=True)
                created.append(step["name"])
            except Exception as err:
                # Never reported as created (RULE 2, RULE 10). The rest of
                # the plan still runs: one bad name must not cost the house.
                failed.append(step["name"])
                _LOGGER.error("[HO-WIZ] Could not create %r under %r: %s",
                              step["name"], step["path"], err)
                continue

            if step["icon_key"]:
                try:
                    await hass.services.async_call(
                        DOMAIN, "update_image",
                        {"item_name": "[Folder] %s" % step["name"],
                         "icon_key": step["icon_key"]}, blocking=True)
                except Exception as err:
                    _LOGGER.warning(
                        "[HO-WIZ] %r was created but its icon was not set: "
                        "%s", step["name"], err)

            if step["shelf_life"]:
                path_key = " > ".join(list(step["path"]) + [step["name"]])
                if await async_set_shelf_life(hass, path_key,
                                              step["shelf_life"]):
                    seeded += 1

        profile["applied_at"] = dt_util.now().isoformat()
        await async_set_home_profile(hass, profile)
        _LOGGER.info(
            "[HO-WIZ] Applied: %d created, %d already there, %d failed, "
            "%d shelf lives seeded.",
            len(created), len(skipped), len(failed), seeded)
        connection.send_result(msg["id"], {
            "applied": True, "created": created, "skipped": skipped,
            "failed": failed, "seeded": seeded,
        })
        return

    connection.send_result(msg["id"], {"error_key": "wiz_bad_action"})


# [ADDED v2026.10.5] The barcode source order, for the panel's sheet.
#
# One command for both directions: with no "sources" it reads, with one it
# writes and reads back. What comes back is what is STORED - the list is
# repaired on read - so the sheet always draws the order that will actually
# be asked rather than the one that was sent.
#
# A refused write returns the unchanged list with saved=False. The panel then
# redraws what is really there instead of showing an order that was never
# saved (RULE 2, RULE 10).
@websocket_api.async_response
async def websocket_barcode_sources(hass, connection, msg):
    saved = None
    if msg.get("sources") is not None:
        saved = await async_set_barcode_sources(hass, msg["sources"])
        if not saved:
            _LOGGER.warning(
                "[HO-BARCODE] A source order was refused: it must list every "
                "source exactly once. Nothing was changed.")
    connection.send_result(msg["id"], {
        "sources": await async_get_barcode_sources(hass),
        "saved": saved,
    })


async def _async_lookup_barcode(hass, connection, msg):
    try:
        # [ADDED v2026.10.6] Refuse a code that cannot be a barcode.
        #
        # This took whatever it was handed. BOTH scan routes reach it - the
        # panel's own scanner over websocket, and the companion app's native
        # scanner through HOAppScanView - so a misread was looked up, missed
        # by every source, and handed to the model to invent a product for a
        # number that was never on the packet.
        #
        # is_gtin, not normalize_barcode: a scanned retail code IS a GTIN,
        # and normalize_barcode is deliberately lenient about length so a
        # short code the user TYPED survives. An ITF short read is numeric
        # and even-length - six digits - so a lenient test has nothing to
        # check and waves it through.
        #
        # The app's scanner is in another repository, so this boundary is the
        # only place reachable from here that protects that route (RULE 31).
        barcode = str(msg.get("barcode", ""))
        if not is_gtin(barcode):
            _LOGGER.warning(
                "[HO-BARCODE] Refused %r: not a valid barcode, so almost "
                "certainly a misread. Nothing was looked up.", barcode[:40],
            )
            connection.send_result(msg["id"], {
                "found": False,
                "error_key": "barcode_misread",
                "suggestion": None,
            })
            return
        lang_code = msg.get("language", hass.config.language)
        db_path = get_db_path(hass)
        history_row = None
        
        try:
            async with aiosqlite.connect(db_path, timeout=10.0) as db:
                db.row_factory = aiosqlite.Row
                async with db.execute("SELECT * FROM barcode_history WHERE barcode=?", (barcode,)) as cursor:
                    history_row = await cursor.fetchone()
        except Exception:
            pass
        
        if history_row:
            h_dict = dict(history_row)
            raw_path = [h_dict.get("level_1", ""), h_dict.get("level_2", ""), h_dict.get("level_3", "")]
            final_path = [p for p in raw_path if p]
            
            connection.send_result(msg["id"], {
                "found": True,
                "item": {
                    "name": h_dict.get("name", ""),
                    "category": h_dict.get("category", ""),
                    "sub_category": h_dict.get("sub_category", ""),
                    "icon_key": h_dict.get("icon_key", ""),
                    "path": final_path
                }
            })
            return

        entries = hass.config_entries.async_entries(DOMAIN)
        if not entries: return
        entry = entries[0]
        
        provider = entry.options.get(CONF_AI_PROVIDER, entry.data.get(CONF_AI_PROVIDER, PROVIDER_GEMINI))
        api_key = entry.options.get(CONF_API_KEY, entry.data.get(CONF_API_KEY, ""))
        mode = entry.options.get(CONF_PROCESSING_MODE, entry.data.get(CONF_PROCESSING_MODE, MODE_HYBRID))
        
        suggestion = {"name": f"Scanned Product ({barcode})", "category": "", "sub_category": "", "icon_key": ""}
        
        if mode == MODE_LOCAL_ONLY or api_key or provider == PROVIDER_OPENAI:
            session = async_get_clientsession(hass)
            lang_map = {"en": "English", "he": "Hebrew", "it": "Italian", "es": "Spanish", "fr": "French", "ar": "Arabic"}
            target_lang = lang_map.get(lang_code, "English")
            
            # [MODIFIED v2026.10.5] The order comes from the options now.
            # See _async_external_product_name: each source has a timeout, a
            # failure is logged with the source named, and the answer is
            # flattened before it reaches the prompt (RULE 11).
            external_hint, hint_source = await _async_external_product_name(
                hass, entry, session, barcode, lang_code)

            # [MODIFIED v2026.10.6] Which source answered decides how the hint
            # is introduced. It was always "I found this in an external
            # barcode database", which would be untrue of a name the model
            # recalled by itself - and telling a model its own guess is a
            # database record is how a guess becomes a fact (RULE 2).
            hint_prompt = ""
            if external_hint and hint_source == BARCODE_SOURCE_AI:
                hint_prompt = (
                    f"You identified this barcode as '{external_hint}' from "
                    f"your own knowledge, NOT from a product database. If "
                    f"that is correct, format and translate it cleanly into "
                    f"{target_lang}. If you are not confident it is right, "
                    f"return 'Unknown Product' instead."
                )
            elif external_hint:
                hint_prompt = f"I found this exact product name from an external barcode database: '{external_hint}'. YOU MUST USE THIS EXACT PRODUCT as your base, but format/translate it cleanly into {target_lang}."
            else:
                hint_prompt = "I could not find this barcode in external databases. Make your absolute best guess what this retail product is based on the manufacturer prefix. If unknown, just return 'Unknown Product'."
            
            prompt = get_barcode_prompt(barcode, hint_prompt, target_lang)
            res_text, err = await safe_smart_router(hass, entry, prompt)
            
            if not err and res_text:
                clean_txt = re.sub(r'```json\s*|```\s*', '', res_text).strip()
                try:
                    parsed = json.loads(clean_txt)
                    if "name" in parsed:
                        suggestion = parsed
                except Exception as e:
                    _LOGGER.error(f"Barcode JSON parse error: {e}")
        
        connection.send_result(msg["id"], {
            "found": False,
            "suggestion": suggestion
        })
    except Exception as e:
        _LOGGER.error(f"Fatal error in websocket_lookup_barcode: {e}")
        connection.send_result(msg["id"], {
            "found": False,
            "suggestion": {"name": f"Scanned Product ({msg.get('barcode', 'unknown')})"}
        })


@websocket_api.async_response
async def websocket_lookup_barcode(hass, connection, msg):
    """The websocket entry point. The work is in _async_lookup_barcode."""
    await _async_lookup_barcode(hass, connection, msg)

# [ADDED v2026.9.24 | 2026-09-24] Purpose: The receipt pipeline, lifted out of
# websocket_ai_chat unchanged so a second caller can run it.
#
# WHY IT MOVED.
# These 331 lines were the body of one branch inside a 900-line websocket
# handler, which meant the only way to scan a receipt was to be a browser with
# the panel open. The companion app needs the same pipeline without a panel,
# and copying it would have left two versions of the one thing in this project
# that must never disagree.
#
# WHAT CHANGED IN THE MOVE: nothing but the exits. The body is byte-identical
# after dedenting; the two connection.send_result(msg["id"], {...}) calls became
# "return {...}" and the caller sends what comes back. It no longer takes
# `connection` or `msg`, because those two calls were their only use.
# [ADDED v2026.10.4] Which location an id from the model actually means.
#
# This replaces two identical copies - the receipt scan and the barcode
# resolve - whose fallback was a SUBSTRING test against the whole path:
#
#     if loc_id and loc_id.lower() in v_str.lower():
#
# first match wins, in dict order. Real ids are a letter plus digits, so an id
# the model invented is usually one or two characters, and a single character
# is inside almost every path - "b" is inside "Libi's room". An invented id
# therefore did not land in General where the user would see it and fix it; it
# landed in whichever room happened to contain that letter. Groceries in a
# child's bedroom, one line at a time.
#
# What is accepted now, in order:
#   1. the id itself, ignoring case
#   2. a full location NAME, ignoring case and any order marker - the model
#      does sometimes answer "Kitchen" instead of "C1", and that is a clear
#      enough statement of intent to honour
#   3. nothing else. A token shorter than MIN_FUZZY is never matched by
#      containment, because it carries no information.
#
# Returning None is a real answer: the caller files the item under General,
# where it is visible in the review queue and one tap from being placed
# (RULE 31 - do not guess).
_ORDER_MARKER_RE = re.compile(r'\[?ORDER_MARKER_\d+\]?[_\s]*')

# A token that LOOKS like an id and did not resolve in step 1 is a
# hallucination. _agent_looks_like_id already decides that for the agent
# paths, which refuse an unresolved id outright - the scan never got the same
# guard, and that is the difference this fixes. Reused rather than restated:
# two copies of a refusal rule drift, and only one of them gets fixed
# (RULE 33d).
#
# It requires a leading letter, so it says nothing about a bare number. "1" is
# inside "[ORDER_MARKER_010] Kitchen" and inside half the paths in a real
# house, so the length floor stays for that case.
_MIN_FUZZY_LOC = 3


def _resolve_location_id(loc_hierarchy_map, loc_id):
    """Return the stored path for an id or name, or None if it does not resolve."""
    want = str(loc_id or "").strip()
    if not want or not loc_hierarchy_map:
        return None

    # 1. The id, as issued.
    folded = want.casefold()
    for key, path in loc_hierarchy_map.items():
        if str(key).casefold() == folded:
            return path

    def _bare(text):
        return _ORDER_MARKER_RE.sub('', str(text)).strip().casefold()

    # 2. A location name, at any level of the path.
    for path in loc_hierarchy_map.values():
        for segment in path:
            if _bare(segment) == folded:
                return path

    # 3. A token inside a name - but only one that could not be an id and is
    #    long enough to carry information. Both tests are needed: "B" is
    #    id-shaped, "1" is not but sits inside almost every path.
    if len(want) >= _MIN_FUZZY_LOC and not _agent_looks_like_id(want):
        for path in loc_hierarchy_map.values():
            for segment in path:
                if folded in _bare(segment):
                    return path

    _LOGGER.debug(
        "[HO-SCAN] location_id %r matched nothing; the item goes to General "
        "rather than to a room it has nothing to do with.", want)
    return None


async def async_process_invoice_scan(
    hass, entry, parsed, clean_txt, image_pages, mime_val,
    loc_hierarchy_map, expense_cats,
):
    """Store a scanned receipt and its items. Returns the panel payload."""
    # [MOVED v2026.9.24] Initialised here rather than in the caller. Its only
    # two uses - the increment and the message - both live in this function,
    # and it was always 0 when the branch was entered.
    added_count = 0
    db_path = get_db_path(hass)

    # [ADDED v2026.9.4 | STAGE 2] Receipt-level handling.
    #
    # The model now returns a "receipt" object alongside the
    # items. Older responses will not have it, so an empty
    # dict keeps this backwards compatible.
    receipt_data = parsed.get("receipt") or {}
    receipt_id = None

    # [ADDED v2026.9.22] Do the lines add up to the total?
    #
    # A discount printed on its own line, or under the
    # item, is easy to read past - the line keeps the
    # shelf price and the basket costs more than the
    # till charged. Nothing downstream can catch that
    # later: the breakdown is summed from product lines,
    # so one missed discount inflates a category for
    # ever, and purchase_history is append-only, so the
    # wrong unit price becomes the price trend.
    #
    # The receipt total is the one number on the page
    # that is not in dispute, so it is the test. When
    # they disagree by more than a unit of currency the
    # same images go back with the arithmetic shown, and
    # what comes back is kept ONLY if it moves the sum
    # closer to the printed total. The model proposes;
    # subtraction decides (RULE 7, RULE 11).
    recon_note = ""
    scanned_items = parsed.get("items") or []
    try:
        paid = float(receipt_data.get("total_amount"))
    except (TypeError, ValueError):
        paid = 0.0
    lines_sum = _lines_total(scanned_items)
    if paid and scanned_items:
        gap = round(lines_sum - float(paid), 2)
        if abs(gap) > RECONCILE_TOLERANCE:
            _LOGGER.info(
                "[HO-SCAN] Receipt does not balance: "
                "lines %.2f vs total %.2f (%.2f).",
                lines_sum, float(paid), gap)
            summary = "\n".join(
                "  [%d] %s x%s @ %s" % (
                    i,
                    str(it.get("name") or "?")[:60],
                    it.get("qty"),
                    it.get("price"))
                for i, it in enumerate(scanned_items)
                if isinstance(it, dict))
            fix_text, fix_err = await safe_smart_router(
                hass, entry,
                get_reconcile_prompt(
                    summary, lines_sum, float(paid),
                    receipt_data.get("currency")),
                image_pages, mime_val)
            fixes = []
            if fix_text and not fix_err:
                try:
                    fix_json = json.loads(re.sub(
                        r'```json\s*|```\s*', '',
                        fix_text).strip())
                    fixes = fix_json.get("fixes") or []
                    recon_note = str(
                        fix_json.get("note") or "")[:200]
                except Exception as fix_parse:
                    _LOGGER.debug(
                        "[HO-SCAN] Reconcile reply "
                        "unreadable: %s", fix_parse)
            candidate, applied = _apply_price_fixes(
                scanned_items, fixes, paid)
            if applied:
                new_sum = _lines_total(candidate)
                new_gap = round(new_sum - float(paid), 2)
                # THE gate. Closer to the printed total
                # or it did not happen - a "correction"
                # that makes the basket wronger is a
                # guess wearing a number (RULE 31).
                if abs(new_gap) < abs(gap):
                    parsed["items"] = candidate
                    scanned_items = candidate
                    lines_sum = new_sum
                    _LOGGER.info(
                        "[HO-SCAN] %d price(s) corrected: "
                        "%.2f -> %.2f against total "
                        "%.2f. %s", applied, gap, new_gap,
                        float(paid), recon_note)
                else:
                    _LOGGER.info(
                        "[HO-SCAN] Correction rejected: "
                        "gap %.2f would become %.2f.",
                        gap, new_gap)

    # Duplicate detection runs BEFORE a single item row is
    # written. Writing first and asking afterwards would
    # leave a half-imported receipt behind if the user then
    # declined.
    existing = await async_find_receipt(
        hass,
        receipt_data.get("vendor"),
        receipt_data.get("receipt_number"),
        # [ADDED v2026.9.27] The total is what lets the lookup recognise the
        # same receipt when the shop name came back written differently.
        receipt_data.get("total_amount"),
    )
    if existing:
        # The counts are the whole point of this message: a
        # re-scan usually happens because the first pass read
        # only part of the document. Without both numbers the
        # user is choosing blind.
        old_count = await async_count_receipt_items(
            hass, existing.get("id")
        )
        new_count = len(parsed.get("items") or [])
        return {
            "response": (
                f"This receipt is already saved.\n\n"
                f"{existing.get('vendor') or '-'} | "
                f"{existing.get('purchase_date') or '-'} | "
                f"{existing.get('total_amount') or '-'} "
                f"{existing.get('currency') or ''}\n"
                f"Saved copy: {old_count} item(s). "
                f"This scan found {new_count}."
            ),
            "duplicate_receipt": {
                "existing_id": existing.get("id"),
                "existing_items": old_count,
                "new_items": new_count,
            },
            "debug": {"intent": "duplicate_receipt"},
        }

    # [ADDED v2026.9.5 | STAGE 2] Persist the scanned
    # document first, then record the row that points at it.
    #
    # This order is deliberate. A receipts row whose
    # file_path names a file that was never written gives a
    # broken screen every time the user opens it. A file with
    # no row is just an orphan on disk. If the write fails,
    # this returns None and the receipt is still recorded -
    # losing the image is much better than losing the amount.
    # [MODIFIED v2026.9.9] Every page is archived, not just
    # the first, so a receipt photographed in four parts can
    # be reopened later as the whole document.
    #
    # Files are written before the receipt row exists,
    # because a row pointing at a file that was never written
    # produces a broken screen every time it is opened, while
    # a file with no row is a harmless orphan.
    stored_pages = await async_store_receipt_pages(
        hass, image_pages, mime_val
    )
    # receipts.file_path stays as page one. It is what the
    # list views use for a thumbnail, and it keeps receipts
    # saved before receipt_pages existed working unchanged.
    stored_file = stored_pages[0] if stored_pages else None

    # Stored even when the item list is empty: a receipt whose
    # header was read is still a record that money was spent,
    # and items can be attached to it by hand later.
    receipt_id = await async_insert_receipt(hass, {
        "receipt_number": receipt_data.get("receipt_number"),
        "vendor": receipt_data.get("vendor"),
        "purchase_date": receipt_data.get("purchase_date"),
        "total_amount": receipt_data.get("total_amount"),
        "currency": receipt_data.get("currency"),
        "file_path": stored_file,
        "item_count": len(parsed.get("items") or []),
        # What the lines added up to AFTER the
        # reconciliation above, so the stored figure is
        # the corrected one and a receipt that still
        # does not balance can be found later.
        #
        # None, not 0, when there were no lines at all.
        # A tank of fuel HAS no products, so zero is
        # not a sum that disagrees with its total by
        # the whole amount - there is simply nothing to
        # compare, and storing 0 would make every
        # service receipt look like the worst
        # discrepancy in the database.
        "lines_total": (lines_sum if scanned_items
                        else None),
        # THE gate. The model proposes a bucket and
        # resolve_expense_category decides: a name that
        # is not already a category is refused, not
        # created, so the chart can never grow a bar
        # nobody chose (RULE 22, RULE 31).
        "expense_category": resolve_expense_category(
            receipt_data.get("expense_category"),
            expense_cats),
    })

    # [FIXED v2026.9.27] A receipt that could not be stored must not leave its
    # items behind.
    #
    # async_insert_receipt returns None on any failure, including the UNIQUE
    # index on (vendor, receipt_number) that exists to stop the same receipt
    # being stored twice. Nothing checked for it, so the lines were written
    # anyway with receipt_id = None: they appeared in the review queue looking
    # like a brand new receipt, detached from any receipt row, and approving
    # one would have recorded a purchase with nothing to attach it to.
    #
    # The lookup runs again first, because the most likely reason the insert
    # failed is that the row is already there - and then the honest answer is
    # the duplicate message, not an error.
    if not receipt_id:
        again = await async_find_receipt(
            hass,
            receipt_data.get("vendor"),
            receipt_data.get("receipt_number"),
            receipt_data.get("total_amount"),
        )
        if again:
            old_count = await async_count_receipt_items(hass, again.get("id"))
            return {
                "response": (
                    f"This receipt is already saved.\n\n"
                    f"{again.get('vendor') or '-'} | "
                    f"{again.get('purchase_date') or '-'} | "
                    f"{again.get('total_amount') or '-'} "
                    f"{again.get('currency') or ''}\n"
                    f"Saved copy: {old_count} item(s). "
                    f"This scan found {len(parsed.get('items') or [])}."
                ),
                "duplicate_receipt": {
                    "existing_id": again.get("id"),
                    "existing_items": old_count,
                    "new_items": len(parsed.get("items") or []),
                },
                "debug": {"intent": "duplicate_receipt_on_insert"},
            }
        _LOGGER.error(
            "[HO-SCAN] Receipt row could not be stored (vendor=%r number=%r); "
            "no items were written.",
            receipt_data.get("vendor"), receipt_data.get("receipt_number"),
        )
        return {
            "error": (
                "The receipt could not be saved, so nothing was added. "
                "Check the Home Assistant log for the reason."
            ),
            "debug": {"intent": "receipt_insert_failed"},
        }

    # Linked after the receipt exists, since page rows need
    # its id. If this fails the files are still on disk and
    # page one still displays from receipts.file_path.
    if receipt_id and stored_pages:
        await async_link_receipt_pages(
            hass, receipt_id, stored_pages, mime_val
        )

    # [MODIFIED v2026.10.2] The whole MAP, not a flattened set of names.
    #
    # known_cats was built by iterating the dict, which yields its keys - so
    # it held the top-level names only. The suggestion check could not tell
    # whether a proposed SUB-category already existed, and _resolve_scan_
    # category needs to know which subs belong to which category.
    try:
        cat_map = await async_get_categories(hass) or {}
    except Exception:
        cat_map = {}
    # [ADDED v2026.10.4] Through the executor: _load_translations opens a
    # file, and that must not happen on the event loop (RULE 13). It caches
    # after the first call, so this is one read per restart.
    try:
        cat_labels, sub_labels = _build_label_map(
            cat_map, await hass.async_add_executor_job(_load_translations))
    except Exception as label_err:
        _LOGGER.debug("Category label map unavailable: %s", label_err)
        cat_labels, sub_labels = {}, {}
    known_cats = {str(c).casefold() for c in cat_map}
    for _subs in cat_map.values():
        known_cats |= {str(s).casefold() for s in (_subs or {})}

    for item in parsed["items"]:
        # [FIXED v2026.10.4] str(item.get("barcode", "0")) on a present null
        # is the string "None", not the default - and "None" is truthy and
        # is not "0", so it was stored, written into barcode_history on
        # approval, and then matched by every barcode-less line of every
        # later receipt. One nappies approval owned the whole shop.
        bcode = normalize_barcode(item.get("barcode"))

        hist_data = None
        # [MODIFIED v2026.10.5] Only ASK the history about a code that
        # travels. A shop-local one would find another shop's product and
        # hand over its category and its room.
        if is_portable_barcode(bcode):
            try:
                async with aiosqlite.connect(db_path, timeout=10.0) as db:
                    db.row_factory = aiosqlite.Row
                    async with db.execute("SELECT * FROM barcode_history WHERE barcode=?", (bcode,)) as cc:
                        hist_row = await cc.fetchone()
                        if hist_row:
                            hist_data = dict(hist_row)
            except Exception: pass

        if hist_data:
            # [FIXED v2026.9.18] The freshly scanned name wins.
            #
            # barcode_history remembers where a product lives
            # and how it is filed, which is worth keeping. The
            # NAME is different: it is whatever language the
            # receipt was read in the first time it was seen.
            # Taking it from history meant a product first
            # scanned in English kept its English name forever,
            # even after the user switched the panel to Hebrew
            # and rescanned the same receipt.
            #
            # History is still the fallback for a scan that
            # produced no readable name.
            scanned_name = (item.get("name") or "").strip()
            nm = scanned_name or hist_data.get("name", "Unknown")
            cat = hist_data.get("category", item.get("category", ""))
            scat = hist_data.get("sub_category", item.get("sub_category", ""))
            icon = hist_data.get("icon_key", item.get("icon_key", None))
            raw_path = [hist_data.get("level_1", ""), hist_data.get("level_2", ""), hist_data.get("level_3", "")]
            raw_path = [p for p in raw_path if p]
        else:
            nm = item.get("name", "Unknown")
            cat = item.get("category", "")
            scat = item.get("sub_category", "")
            icon = item.get("icon_key", None)
            loc_id = item.get("location_id", "")

            # [MODIFIED v2026.10.4] One resolver, and it refuses to guess.
            # See _resolve_location_id: the substring fallback this replaces
            # put an item wherever a single character happened to match.
            raw_path = _resolve_location_id(loc_hierarchy_map, loc_id)
            if not raw_path:
                raw_path = ["General"]

        # [MODIFIED v2026.9.4 | STAGE 2] Unit price, purchased
        # quantity and the receipt link now travel with the
        # item. _coerce_amount in database.py turns an
        # unreadable price into NULL rather than 0, so an
        # unknown price is never recorded as free.
        item_qty = int(item.get("qty", 1) or 1)
        # [ADDED v2026.10.2] Only a category that already exists is written.
        #
        # Before the write, so async_register_subcategory_if_new - which
        # async_add_item_db_safe calls - never sees a name that is not
        # already real. That registration is where the junk entries came
        # from, and it cannot be fixed downstream of itself.
        # [ADDED v2026.10.4] Back to the canonical identifier first, so a
        # model that answered in the interface language is understood
        # instead of having every item rejected.
        safe_cat, safe_scat, cat_proposal = _resolve_scan_category(
            cat_map,
            _canonical_name(cat_labels, cat),
            _canonical_name(sub_labels, scat),
            nm)
        await async_add_item_db_safe(
            hass, nm, item_qty, raw_path, safe_cat, safe_scat, "pending",
            icon, bcode,
            purchase_price=item.get("price"),
            quantity_purchased=item_qty,
            receipt_id=receipt_id,
            # [ADDED v2026.9.30] The scanner's estimate; the
            # user can correct it on the item card.
            expiry_date=item.get("expiry_date"),
            warranty_end_date=item.get("warranty_end_date"),
            # [ADDED v2026.9.20] A note, not a category.
            # See _clean_category_suggestion.
            # [MODIFIED v2026.10.2] The model's own proposal if it made one,
            # otherwise the sub-category it tried to write and could not.
            # Either way it is a note for the user, never a category.
            suggested_category=_clean_category_suggestion(
                item.get("suggest_category") or cat_proposal, known_cats),
        )

        added_count += 1

        # Write the current name back, so the next scan of
        # this barcode and any other screen reading history
        # both show what the user last confirmed rather than
        # the first language it was ever seen in.
        if bcode and bcode != "0" and nm:
            try:
                async with aiosqlite.connect(db_path, timeout=10.0) as db:
                    await db.execute(
                        "UPDATE barcode_history SET name = ? WHERE barcode = ?",
                        (nm, bcode),
                    )
                    await db.commit()
            except Exception as hist_err:
                _LOGGER.debug("Could not refresh barcode name: %s", hist_err)

        item["name"] = nm 
        item["_resolved_path"] = raw_path

    hass.bus.async_fire("home_organizer_db_update")

    ai_message = parsed.get("message", f"✅ I have scanned the document and added {added_count} items to the Review tab.")
    response_text = f"{ai_message}\n\n"
    for i in parsed["items"]:
        p_repaired = i.get("_resolved_path", ["General"])
        display_path = []
        for node in p_repaired:
            cl_match = re.match(r'^\[?(ORDER_MARKER_\d+)\]?[_\s]+(.*)', node)
            if cl_match:
                display_path.append(f"[{cl_match.group(1)}] {cl_match.group(2)}")
            else:
                display_path.append(node)

        path_str = " > ".join(display_path).replace("ORDER_MARKER", "").replace("[", "").replace("]", "")
        response_text += f"- **{i.get('name')}** (x{i.get('qty')}) -> _{path_str}_\n"

    return {
        "response": response_text,
        # [ADDED v2026.10.3] A scan that stored a header and no lines has to
        # SAY so.
        #
        # Rule 11 of the invoice prompt tells the model to return
        # "add_invoice" with an empty items array when it can read the header
        # but no products - a tank of fuel genuinely has none - and this
        # function handles that and stores the header. The panel then read
        # receipt_id and nothing else, so the user saw an empty review queue
        # and no explanation, and the receipt existed only in the Receipts
        # tab. Indistinguishable from the scan being ignored.
        #
        # A key, not prose: the panel translates it. The older messages in
        # this file are English built server-side, which is a separate
        # pre-existing problem (RULE 18).
        "no_items": added_count == 0,
        "notice_key": "scan_no_items" if added_count == 0 else None,
        "debug": {"raw_json": clean_txt, "intent": "add_invoice",
                  "added": added_count},

        # [ADDED v2026.9.14] The panel scrolls to this scan once the

        # review list refreshes. Without it the user is dropped at the

        # top of a list that may already hold several scans.

        "receipt_id": receipt_id
    }

# [MODIFIED v2026.9.24 | 2026-09-24] Purpose: The body moved behind a name with
# an underscore so a second caller can run it. The websocket entry point is
# the wrapper below; the companion app reaches the SAME function through
# HOAppScanView with a connection that captures the reply. Nothing in this
# function changed - the alternative was a second copy of the receipt
# pipeline, which is the one duplication this project cannot afford (RULE 33d).
async def _async_ai_chat(hass, connection, msg):
    try:
        user_message = msg.get("message", "")
        image_data = msg.get("image_data") 
        mime_val = msg.get("mime_type", "image/jpeg") 

        # [ADDED v2026.9.8] image_data may be a list of pages of ONE receipt.
        # image_pages is what gets sent to the model: it sees every page in a
        # single request, which is what lets it read the header from page one,
        # collect lines from all pages, and treat the overlap between two
        # photographs as the same lines rather than as new ones.
        image_pages = (
            [x for x in image_data if x]
            if isinstance(image_data, list) else
            ([image_data] if image_data else [])
        )
        # Anything downstream that only asks "is there an image" is unchanged.
        image_data = image_pages[0] if image_pages else None
        
        lang_code = msg.get("language", hass.config.language)
        lang_map = {"en": "English", "he": "Hebrew", "it": "Italian", "es": "Spanish", "fr": "French", "ar": "Arabic"}
        target_lang = lang_map.get(lang_code, "English")
        
        entries = hass.config_entries.async_entries(DOMAIN)
        if not entries:
            connection.send_result(msg["id"], {"error": "Integration not loaded"})
            return
            
        entry = entries[0]
        
        provider = entry.options.get(CONF_AI_PROVIDER, entry.data.get(CONF_AI_PROVIDER, PROVIDER_GEMINI))
        api_key = entry.options.get(CONF_API_KEY, entry.data.get(CONF_API_KEY, ""))
        mode = entry.options.get(CONF_PROCESSING_MODE, entry.data.get(CONF_PROCESSING_MODE, MODE_HYBRID))
        
        if mode != MODE_LOCAL_ONLY and not api_key and provider != PROVIDER_OPENAI:
            connection.send_result(msg["id"], {"error": "API Key missing."})
            return

        existing_locs_str = ""
        existing_cats_str = ""
        loc_hierarchy_map = {}
        
        async def async_fetch_context():
            nonlocal existing_locs_str, existing_cats_str
            try:
                db_path = get_db_path(hass)
                catalog_map = await async_get_or_create_catalog_ids(hass)
                
                def local_quick_regex(s):
                    if not s: return s
                    m = re.match(r'^\[?(ORDER_MARKER_\d+)\]?[_\s]+(.*)', str(s))
                    if m: return f"[{m.group(1)}] {m.group(2)}"
                    return str(s)

                async with aiosqlite.connect(db_path, timeout=10.0) as db:
                    async with db.execute("SELECT DISTINCT level_1, level_2, level_3 FROM items WHERE type != 'pending'") as cc:
                        loc_prompt_list = []
                        for r in await cc.fetchall():
                            l1_raw, l2_raw, l3_raw = r[0], r[1], r[2]
                            
                            l1_clean = local_quick_regex(l1_raw) if l1_raw else None
                            l2_clean = local_quick_regex(l2_raw) if l2_raw else None
                            l3_clean = local_quick_regex(l3_raw) if l3_raw else None
                            
                            if l1_raw:
                                raw_path = [l1_raw]
                                clean_path = [l1_clean]
                                root_id_num = catalog_map.get('root', {}).get(l1_clean)
                                if not root_id_num: continue
                                alpha_id = to_alpha_id(root_id_num)
                                cat_id = alpha_id

                                if l2_raw:
                                    raw_path.append(l2_raw)
                                    clean_path.append(l2_clean)
                                    l2_id_num = catalog_map.get(l1_clean, {}).get(l2_clean)
                                    if l2_id_num:
                                        cat_id = f"{alpha_id}{l2_id_num}"
                                    
                                    if l3_raw:
                                        raw_path.append(l3_raw)
                                        clean_path.append(l3_clean)
                                        l3_id_num = catalog_map.get(f"{l1_clean}_{l2_clean}", {}).get(l3_clean)
                                        if l3_id_num:
                                            cat_id = f"{alpha_id}{l2_id_num}.{l3_id_num}"
                                
                                if cat_id not in loc_hierarchy_map:
                                    loc_hierarchy_map[cat_id] = raw_path
                                    loc_prompt_list.append(f"ID '{cat_id}': {' > '.join(clean_path)}")
                        
                        existing_locs_str = "\n".join(loc_prompt_list)
                    
                    # [MODIFIED v2026.9.28] Read the real category list, with
                    # its sub-categories.
                    #
                    # This used to be SELECT DISTINCT category FROM items, which
                    # had two consequences. A category nobody had filed anything
                    # under yet was invisible, so a category the user had just
                    # created could not be chosen by the assistant. And
                    # sub-categories were never sent at all, which made the rule
                    # "only invent a sub-category when nothing close exists"
                    # impossible to follow - the model could not see what
                    # existed.
                    cat_map = await async_get_categories(hass)
                    existing_cats_str = "\n".join(
                        f"{cat}: {', '.join(subs.keys())}" if subs else f"{cat}:"
                        for cat, subs in cat_map.items()
                    )
            except Exception as ex:
                _LOGGER.error(f"Context fetch error: {ex}")
        
        await async_fetch_context()

        if image_data:
            if user_message.lower().startswith("stylist"):
                hass.bus.async_fire("home_organizer_chat_progress", {
                    "step": "Analyzing Garment...",
                    "debug_type": "image_scan",
                    "debug_label": "Stylist Vision",
                    "debug_content": "Identifying clothing item..."
                })
                
                vision_prompt = """Analyze this clothing item. Return ONLY a JSON object in this format:
                {
                    "intent": "add_clothing",
                    "name": "E.g., Blue Denim Jacket",
                    "category": "Clothing",
                    "sub_category": "E.g., Shirts, Pants, Outerwear"
                }"""
                
                res_text, err = await safe_smart_router(hass, entry, vision_prompt, image_data, mime_val)
                if err:
                    connection.send_result(msg["id"], {"error": f"AI Error: {err}"})
                    return
                
                clean_txt = re.sub(r'```json\s*|```\s*', '', res_text).strip()
                try:
                    parsed = json.loads(clean_txt)
                    if parsed.get("intent") == "add_clothing":
                        nm = parsed.get("name", "Unknown Garment")
                        cat = "Clothing"
                        scat = parsed.get("sub_category", "Accessories")
                        
                        await async_add_item_db_safe(
                            hass, nm, 1, ["General"], cat, scat, "pending", None, "0"
                        )
                        hass.bus.async_fire("home_organizer_db_update")
                        
                        connection.send_result(msg["id"], {
                            "response": f"👗 **Garment Identified:** {nm}\nI've added this item to your **Review** tab so you can assign it to a closet.",
                            "debug": {"raw_json": clean_txt, "intent": "add_clothing"}
                        })
                        return
                except Exception as e:
                    _LOGGER.debug("Garment data parse failed: %s", e)
                    connection.send_result(msg["id"], {"error": "Failed to parse garment data."})
                    return
            else:
                # [ADDED v2026.9.22] The spending buckets the model may pick
                # from. Read here rather than baked into the prompt so a
                # category the user adds is offered on the very next scan.
                expense_cats = await async_get_expense_categories(hass)
                expense_cats_str = (
                    "\n".join(f"- {c}" for c in expense_cats)
                    if expense_cats else "(none)")
                invoice_prompt = get_invoice_prompt(
                    target_lang, existing_locs_str, existing_cats_str,
                    user_message, expense_cats_str)

                hass.bus.async_fire("home_organizer_chat_progress", {
                    "step": "Scanning Document...",
                    "debug_type": "image_scan",
                    "debug_label": "Invoice Prompt",
                    "debug_content": invoice_prompt
                })

                # Every page goes in one call. safe_smart_router accepts a
                # list and passes it straight into the provider payload.
                res_text, err = await safe_smart_router(hass, entry, invoice_prompt, image_pages, mime_val)
                if err:
                    connection.send_result(msg["id"], {"error": f"AI Error: {err}"})
                    return
                if not res_text:
                    connection.send_result(msg["id"], {"error": "AI Response Empty"})
                    return
                    
                clean_txt = re.sub(r'```json\s*|```\s*', '', res_text).strip()
                
                parsed = {}
                try:
                    parsed = json.loads(clean_txt)
                    
                    if parsed.get("intent") == "clarify":
                        connection.send_result(msg["id"], {
                            "response": parsed.get("question", "I am not sure where to file these items. Please guide me."),
                            "debug": {"intent": "clarify", "raw_json": clean_txt}
                        })
                        return

                    if parsed.get("intent") == "add_invoice" and "items" in parsed:
                        result = await async_process_invoice_scan(
                            hass, entry, parsed, clean_txt, image_pages, mime_val,
                            loc_hierarchy_map, expense_cats,
                        )
                        connection.send_result(msg["id"], result)
                        return

                    # [FIXED v2026.10.3] Neither shape: say so instead of
                    # falling out of the branch.
                    #
                    # There was no else here. A reply that parsed as JSON but
                    # was neither "clarify" nor "add_invoice" WITH an items
                    # key - "add_invoice" with the key absent is the easy one
                    # to produce - left this block with no send_result and no
                    # return, and execution carried on into the barcode
                    # handler below. The websocket call came back with no
                    # result, no error and no log line, so a scan that failed
                    # was indistinguishable from one that was ignored
                    # (RULE 2, RULE 10).
                    _LOGGER.error(
                        "[HO-SCAN] Unusable reply shape: intent=%r keys=%s. "
                        "Nothing was saved.",
                        parsed.get("intent"), sorted(parsed),
                    )
                    connection.send_result(msg["id"], {
                        "error_key": "scan_bad_reply",
                        "error": (
                            "The scan did not come back in a usable form, so "
                            "nothing was saved. Try again with a clearer "
                            "photograph."
                        ),
                        "debug": {"intent": "scan_bad_reply",
                                  "got_intent": parsed.get("intent"),
                                  "raw": clean_txt},
                    })
                    return

                except Exception as e:
                    connection.send_result(msg["id"], {"response": f"❌ Could not parse invoice data. Error: {str(e)}", "debug": {"raw": clean_txt}})
                    return

        if user_message.startswith("RESOLVE_BARCODE:"):
            barcode_parts = user_message.replace('RESOLVE_BARCODE:', '').split('-', 1)
            barcode_id = barcode_parts[0].strip()
            manual_name = barcode_parts[1].strip() if len(barcode_parts) > 1 else ""

            hint_text = f"The user scanned a barcode and verified the name is: '{manual_name}'. YOU MUST USE EXACTLY THIS NAME for the product name. Do not invent a different name. Categorize this item logically and assign it to a physical room."

            step1_prompt = get_intent_resolve_prompt(hint_text, existing_locs_str, target_lang)
            
            raw_analysis, err = await safe_smart_router(hass, entry, step1_prompt)
            if not err and raw_analysis:
                clean_txt = re.sub(r'```json\s*|```\s*', '', raw_analysis).strip()
                try:
                    analysis_json = json.loads(clean_txt)
                    if analysis_json.get("intent") == "add" and analysis_json.get("items"):
                        item = analysis_json["items"][0]
                        nm = item.get("name")
                        qt = item.get("qty", 1)
                        loc_id = item.get("location_id", "")
                        
                        # [MODIFIED v2026.10.4] The same resolver as the
                        # receipt scan. These were two identical copies, and
                        # a fix to one would have missed the other
                        # (RULE 33a.6).
                        pt = _resolve_location_id(loc_hierarchy_map, loc_id)
                        if not pt:
                            pt = ["General"]
                        
                        cat = item.get("category", "")
                        sub_cat = item.get("sub_category", "")
                        icon_key = item.get("icon_key", None)
                        
                        await async_add_item_db_safe(hass, nm, qt, pt, cat, sub_cat, "pending", icon_key, barcode_id)
                        hass.bus.async_fire("home_organizer_db_update")
                        
                        resp_text = f"✅ Added {nm} to the Review tab."
                        connection.send_result(msg["id"], {"response": resp_text})
                        return
                except Exception: pass
            
            connection.send_result(msg["id"], {"error": "Failed to resolve barcode."})
            return

        # [MODIFIED v10.0.0] Identify the caller. connection.user is the
        # authenticated Home Assistant user behind this websocket command.
        # It is forwarded to the agent loop so the smart home agent can run a
        # real permission check before any service call, and it keys the
        # session so histories are never shared between users.
        ws_user = getattr(connection, "user", None)
        ws_user_id = getattr(ws_user, "id", None)
        session_key = f"web_session_{ws_user_id or 'anonymous'}"

        if session_key not in ACTIVE_SESSIONS:
            ACTIVE_SESSIONS[session_key] = []

        # [ADDED v2026.9.17] Bind the conversation to the open recipe.
        #
        # The cookbook used to bind by sending the sentence "Let's cook X" and
        # letting the model find the dish by name. Anything typed afterwards
        # was just text, so "make it 1000g of flour" could be read as a
        # request for a brand-new recipe rather than a change to the one on
        # screen.
        #
        # The panel now names the recipe outright, and it is loaded into the
        # cooking state HERE, deterministically, from the database. The model
        # is told which recipe it is talking about; it does not get to decide.
        ws_recipe_id = msg.get("recipe_id")

        # [ADDED v2026.9.19] Nothing open means nothing bound.
        #
        # The cookbook sends recipe_id on every message and sends it as null
        # when no recipe is open. That null used to fall through this whole
        # block, leaving the binding from the LAST recipe in place - so a
        # question typed on the contents page was still understood as being
        # about a recipe the user had closed. "Suggest something for dinner"
        # was read as a change to that recipe, which is why it never opened a
        # page of its own.
        #
        # The distinction is between a key that is PRESENT and null - the
        # cookbook stating that nothing is open - and a key that is absent,
        # which is every other caller saying nothing about recipes at all.
        # Only the first clears anything.
        #
        # A walkthrough in progress is left alone. Someone cooking from the
        # book may well go back to the contents page mid-recipe, and losing
        # their place there would be worse than the bug this fixes.
        if "recipe_id" in msg and not ws_recipe_id:
            current = state_manager.read_state(
                ACTIVE_SESSIONS[session_key], state_manager.COOKING_STATE_KEY
            ) or {}
            if current.get("recipe_id") and not current.get("steps"):
                state_manager.clear_state(
                    ACTIVE_SESSIONS[session_key],
                    state_manager.COOKING_STATE_KEY,
                )
                _LOGGER.info(
                    "[HO-COOKING] Nothing open in the cookbook - unbound from "
                    "recipe %s", current.get("recipe_id"),
                )

        if ws_recipe_id:
            try:
                bound = await recipes_db.async_get_by_id(hass, ws_recipe_id)
            except Exception as bind_err:
                bound = None
                _LOGGER.warning("Could not bind recipe %s: %s",
                                ws_recipe_id, bind_err)
            if bound:
                current = state_manager.read_state(
                    ACTIVE_SESSIONS[session_key], state_manager.COOKING_STATE_KEY
                ) or {}
                # Only rebuilt when the conversation is not already on this
                # recipe, so re-binding on every message cannot reset the
                # step the user has walked to, or undo a change they have
                # already approved for this cook.
                if str(current.get("recipe_id") or "") != str(ws_recipe_id):
                    # [ADDED v2026.9.20] A different recipe starts a different
                    # conversation.
                    #
                    # The binding was replaced but the TALK was not. The whole
                    # exchange about the previous recipe stayed in the session,
                    # so asking "translate this recipe" on the second one was
                    # answered from the first: its full text was still the most
                    # recent recipe in the conversation, and the model had no
                    # reason to think the request was about anything else. The
                    # translation then landed on the page the user was actually
                    # looking at, which is how one recipe ended up wearing
                    # another's words.
                    #
                    # Everything said about the old recipe goes. What survives
                    # is another agent's state - a shopping draft is not part
                    # of this conversation and must not be collateral (RULE 31:
                    # clear what you meant to clear, nothing else).
                    previous_id = current.get("recipe_id")
                    ACTIVE_SESSIONS[session_key] = [
                        m for m in ACTIVE_SESSIONS[session_key]
                        if m.get("role") == "system"
                        and isinstance(m.get("content"), str)
                        and m["content"].startswith(
                            state_manager.SHOPPING_DRAFT_KEY + ":")
                    ]
                    # A change frozen against the old recipe, and a timer
                    # offered for a step of it, are both answers to questions
                    # that are no longer on screen.
                    if previous_id:
                        recipe_edits.clear(ws_user_id, previous_id)
                    _LOGGER.info(
                        "[HO-COOKING] Switched from recipe %s to %s - the "
                        "previous conversation was cleared.",
                        previous_id, ws_recipe_id,
                    )
                    # [FIXED v2026.9.17] Binding is CONTEXT, not a cooking
                    # session. "steps" must stay empty.
                    #
                    # This used to copy the recipe's steps in. The agent reads
                    # has_active_steps = bool(state["steps"]) as "a
                    # step-by-step walkthrough is running", and its FIX FIRST
                    # safety rule then treats EVERY message as an adjustment
                    # to that walkthrough. So merely opening a recipe made
                    # "Cook this with me" get coerced into fix_recipe - the
                    # full recipe was never printed - and every save or update
                    # was rerouted the same way.
                    #
                    # The steps are still handed over, under a name that says
                    # what they are for: the agent can quote them when it
                    # proposes a change, and nothing treats them as a session
                    # in progress. Pressing "Cook this with me" is what starts
                    # one, which is what that button is for.
                    state_manager.write_state(
                        ACTIVE_SESSIONS[session_key],
                        state_manager.COOKING_STATE_KEY,
                        {
                            "steps": [],
                            "current_idx": 0,
                            "timers": bound.get("timers") or [],
                            "ingredients": bound.get("ingredients") or [],
                            "reference_steps": bound.get("steps") or [],
                            "recipe_title": bound.get("name") or "Saved recipe",
                            "language": bound.get("language") or "en",
                            # Deliberately the SAME value the agent's own
                            # loader uses. _auto_save_completed_recipe treats
                            # anything else as a recipe that needs saving,
                            # which for a recipe that came out of the database
                            # would re-save it under its own name and stamp a
                            # new source_type on it (RULE 33a.8). This is a
                            # recipe loaded from the database; saying so keeps
                            # that path correct.
                            "source_type": "loaded_from_db",
                            "recipe_id": bound.get("id"),
                        },
                    )
                    _LOGGER.info(
                        "[HO-COOKING] Chat bound to recipe %s (%s)",
                        ws_recipe_id, bound.get("name"),
                    )

        ACTIVE_SESSIONS[session_key].append({"role": "user", "content": user_message})

        # [ADDED v2026.10.1] The sous-chef is reachable from the cookbook and
        # nowhere else.
        #
        # The test is the KEY being present, not its value. The cookbook is
        # the only caller that sends recipe_id at all - see the binding block
        # above - and it sends it as null when nothing is open. Gating on a
        # truthy value would break the behaviour that block went out of its
        # way to keep: a walkthrough continues when the user steps back to
        # the contents page, and losing their place there is worse.
        #
        # The panel's GENERAL chat does not send the key, so a recipe
        # question there is answered as an ordinary question too.
        final_reply = await safe_universal_agent_loop(
            hass, entry, mode, ACTIVE_SESSIONS[session_key], target_lang,
            existing_locs_str, loc_hierarchy_map, user_id=ws_user_id,
            allow_cooking=("recipe_id" in msg),
            # [ADDED v2026.10.10] Not the same thing as allow_cooking: that
            # says the cookbook is the caller, this says a recipe is open
            # on screen. A question asked with one open is about it.
            recipe_open=bool(ws_recipe_id),
        )

        if len(ACTIVE_SESSIONS[session_key]) > 10:
            ACTIVE_SESSIONS[session_key] = ACTIVE_SESSIONS[session_key][-10:]

        # [ADDED v2026.9.17] Speak the reply on the caller's own phone when
        # the panel has asked for it, which it does only when its own engine
        # is unavailable. Targeted at the authenticated websocket user, so a
        # reply can never be read aloud in somebody else's house.
        if msg.get("speak") and ws_user_id and final_reply:
            try:
                reminders_scheduler.async_speak_to_user(
                    hass, ws_user_id, final_reply
                )
            except Exception as speak_err:
                # Never fail the reply because the audio could not be sent.
                _LOGGER.warning("Could not speak reply: %s", speak_err)

        # [ADDED v2026.9.17] Hand back any change the agent has PROPOSED.
        #
        # Read here rather than plumbed out through the agent loop: the agent
        # froze it in recipe_edits as a side effect, and this is the one place
        # that knows both the authenticated user and the recipe in hand.
        #
        # Nothing has been written to the recipe at this point. This is the
        # question, not the answer.
        result = {"response": final_reply}

        # [MOVED v2026.9.19] A recipe the assistant has just written.
        #
        # Asking from the contents page - "suggest something for dinner from
        # what is in the fridge" - should end with that recipe OPEN, not with
        # its text scrolling past in the chat. The panel is told which one so
        # it can turn to the page.
        #
        # [FIXED v2026.9.19] This used to sit inside the block below, which
        # runs only when the panel names an open recipe. On the contents page
        # there is no open recipe - that is the whole point - so the marker
        # was never read and the panel was never told. The recipe WAS being
        # written; it just appeared in the cookbook silently while the chat
        # showed the text, which is exactly what was reported.
        #
        # It belongs outside: a recipe that has only just been created cannot
        # have an id the panel could have sent.
        for m in ACTIVE_SESSIONS[session_key]:
            content = m.get("content")
            if (m.get("role") == "system" and isinstance(content, str)
                    and content.startswith("HO_RECIPE_SAVED:")):
                result["saved_recipe_id"] = content.split(":", 1)[1]
        if result.get("saved_recipe_id"):
            # Consumed, so one save cannot reopen the page on every later turn.
            ACTIVE_SESSIONS[session_key] = [
                m for m in ACTIVE_SESSIONS[session_key]
                if not (m.get("role") == "system"
                        and isinstance(m.get("content"), str)
                        and m["content"].startswith("HO_RECIPE_SAVED:"))
            ]

        if ws_recipe_id and ws_user_id:
            # [ADDED v2026.9.17] A typed approval - "yes", "save it" - reaches
            # the SAME execution boundary the buttons use. The agent leaves a
            # marker naming the scope it understood; the write happens here,
            # from the frozen proposal, never from anything in this turn's
            # model output.
            session = ACTIVE_SESSIONS[session_key]
            approved_scope = None
            for m in session:
                content = m.get("content")
                if (m.get("role") == "system" and isinstance(content, str)
                        and content.startswith("HO_EDIT_APPROVED:")):
                    approved_scope = content.split(":", 1)[1]
            if approved_scope:
                # Consumed immediately, so one approval can never apply twice.
                ACTIVE_SESSIONS[session_key] = [
                    m for m in session
                    if not (m.get("role") == "system"
                            and isinstance(m.get("content"), str)
                            and m["content"].startswith("HO_EDIT_APPROVED:"))
                ]
                outcome = await recipe_edits.async_apply(
                    hass, ws_user_id, ws_recipe_id, approved_scope
                )
                if not outcome.get("error"):
                    result["applied_edit"] = outcome
                    _absorb_applied_edit(ws_user_id, ws_recipe_id, outcome)

            # [ADDED v2026.9.17] An emblem the user asked to have redrawn.
            # Both values were validated against the allow-lists in the agent
            # before the marker was written; the panel does the drawing.
            # [MODIFIED v2026.9.17] An emblem the assistant DESIGNED, as a
            # drawing spec. Shapes and numbers only - it was rebuilt field by
            # field against a fixed list in the agent - so nothing that could
            # carry markup travels here. The panel draws it.
            emblem_spec = None
            for m in ACTIVE_SESSIONS[session_key]:
                content = m.get("content")
                if (m.get("role") == "system" and isinstance(content, str)
                        and content.startswith("HO_EMBLEM_SPEC:")):
                    emblem_spec = content[len("HO_EMBLEM_SPEC:"):]
            if emblem_spec:
                ACTIVE_SESSIONS[session_key] = [
                    m for m in ACTIVE_SESSIONS[session_key]
                    if not (m.get("role") == "system"
                            and isinstance(m.get("content"), str)
                            and m["content"].startswith("HO_EMBLEM_SPEC:"))
                ]
                try:
                    result["emblem_spec"] = json.loads(emblem_spec)
                except ValueError:
                    _LOGGER.warning("Emblem spec could not be read back.")

            # [ADDED v2026.9.20] A timer the assistant has offered.
            #
            # Only announced on the turn it was offered, for the same reason
            # a proposal is: an unanswered offer that came back after every
            # later message would read as the assistant nagging.
            #
            # The minutes and label are sent so the panel can SAY what it is
            # offering. They are not what gets scheduled - that is read back
            # from this same state when the answer arrives - so nothing the
            # panel returns can change the timer.
            offered_now = any(
                m.get("role") == "system"
                and isinstance(m.get("content"), str)
                and m["content"].startswith("HO_TIMER_ASKED:")
                for m in ACTIVE_SESSIONS[session_key]
            )
            if offered_now:
                ACTIVE_SESSIONS[session_key] = [
                    m for m in ACTIVE_SESSIONS[session_key]
                    if not (m.get("role") == "system"
                            and isinstance(m.get("content"), str)
                            and m["content"].startswith("HO_TIMER_ASKED:"))
                ]
                offer = state_manager.read_state(
                    ACTIVE_SESSIONS[session_key],
                    state_manager.TIMER_OFFER_KEY)
                if offer:
                    result["pending_timer"] = {
                        "minutes": offer.get("minutes"),
                        "label": offer.get("label") or "",
                    }

            # [FIXED v2026.9.17] Only a proposal made on THIS turn is sent.
            #
            # This used to hand over whatever was still pending, every time
            # the user said anything. An unanswered proposal then came back
            # on screen after each later message - the "previous save
            # message popping up again" that was reported. The proposal
            # itself still waits in recipe_edits for its answer; it just
            # stops re-announcing itself.
            proposed_now = any(
                m.get("role") == "system"
                and isinstance(m.get("content"), str)
                and m["content"].startswith("HO_EDIT_PROPOSED:")
                for m in ACTIVE_SESSIONS[session_key]
            )
            if proposed_now:
                ACTIVE_SESSIONS[session_key] = [
                    m for m in ACTIVE_SESSIONS[session_key]
                    if not (m.get("role") == "system"
                            and isinstance(m.get("content"), str)
                            and m["content"].startswith("HO_EDIT_PROPOSED:"))
                ]
                pending = recipe_edits.get(ws_user_id, ws_recipe_id)
                if pending:
                    result["pending_edit"] = pending

        connection.send_result(msg["id"], result)
        return

    except asyncio.TimeoutError:
        _LOGGER.error("AI Chat Timeout Processing", exc_info=True)
        connection.send_result(msg["id"], {"error": "Timeout Error: Request took too long."})
    except Exception as e:
        _LOGGER.error(f"AI Chat general error: {e}", exc_info=True)
        connection.send_result(msg["id"], {"error": f"General Error: {str(e)}"})


@websocket_api.async_response
async def websocket_ai_chat(hass, connection, msg):
    """The websocket entry point. The work is in _async_ai_chat."""
    await _async_ai_chat(hass, connection, msg)

@websocket_api.async_response
async def websocket_save_avatar(hass, connection, msg):
    try:
        import base64
        user_id = connection.user.id
        img_b64 = msg.get("image_data")
        if img_b64 and "," in img_b64:
            img_b64 = img_b64.split(",")[1]
        
        # [MODIFIED v2026.10.13] Where the images are, not always www. This
        # photo is of the user; it goes where they chose to keep their data.
        cfg = hass.data.get(DOMAIN, {}).get("config", {})
        www_dir = cfg.get("img_path", hass.config.path("www", IMG_DIR))
        # [MODIFIED v2026.10.13] Made ready through storage.ready_dir_sync:
        # the images may be on a network folder, and one that is not
        # connected must not be recreated on the Home Assistant disk.
        await hass.async_add_executor_job(
            storage.ready_dir_sync, www_dir, cfg.get("images_mount"))
        
        # [FIXED v2026.10.13] The Stylist's own definition of the file, so
        # the photo written here is the photo it reads. Refuses an id that
        # is not a plain id, through the error path below.
        avatar_path = storage.avatar_path(www_dir, user_id)
        if not avatar_path:
            raise ValueError("not a plain user id; no photo file is named "
                             "after it")
        
        def write_file():
            with open(avatar_path, "wb") as f:
                f.write(base64.b64decode(img_b64))
                
        await hass.async_add_executor_job(write_file)
        connection.send_result(msg["id"], {"status": "success"})
    except Exception as e:
        connection.send_result(msg["id"], {"error": str(e)})

# [ADDED v2026.9.20 | 2026-09-20] Draw an icon for ONE item, on request.
#
# WHY THIS IS A SEPARATE PATH - permanent architectural note.
#
# The assistant already draws an icon while it is adding an item by voice.
# Two other routes into the inventory do not: a receipt is read in a single
# call carrying every line on the page, and a barcode lookup answers about a
# product it has never seen. Both still choose from the shipped library,
# deliberately - a drawing per line would multiply the size of the one answer
# that a whole receipt depends on, and a truncated answer loses the receipt,
# not just its pictures.
#
# So the drawing is offered where it costs one call and the user is already
# looking at the result: the Change Icon window. That also makes it THEIR
# choice rather than something that happens to their data unasked.
#
# WHAT CROSSES THE BOUNDARY. The panel sends an item id and a sentence. The
# NAME of the thing being drawn is read from the database here, never taken
# from the message. What comes back from the model is a list of shapes, and
# validate_icon_spec rebuilds it field by field before a single character is
# stored (RULE 7, RULE 11, RULE 15). Nothing on the row is touched except
# icon_spec (RULE 33a.8).
# [ADDED v2026.9.20] A category name the scanner PROPOSED, or None.
#
# WHY A SUGGESTION AND NOT A CATEGORY - permanent architectural note.
#
# A receipt can carry something no shelf in the house fits: a guitar, a
# fishing rod, a socket set. The scan used to be allowed to stop and ask,
# which cost the user the whole receipt - the question was shown INSTEAD of
# the fifty items just read - and letting the model open the category
# instead would produce 'Food', 'Groceries' and 'Foodstuffs' inside a week,
# with nothing to merge them afterwards (RULE 22).
#
# So the item is filed under the nearest existing category and the proposal
# rides along as a note. The review tab shows it with a button. Pressing
# that button is the explicit user action RULE 22 requires, and until it is
# pressed nothing has been created.
#
# This is model output, so it is checked rather than trusted: a length, a
# character whitelist, and a name that does not already exist (RULE 11).
_CATEGORY_NAME = re.compile(r"\A[^\W\d_][\w \-&'/]{0,59}\Z", re.UNICODE)


# [ADDED v2026.9.22] DOES THE RECEIPT ADD UP?
#
# A scanned line sometimes carries the shelf price instead of the price
# actually paid - the discount is printed on its own line, or below the
# item, and the reader takes the larger number. Add the lines up and the
# basket costs more than the till charged.
#
# That error is invisible until it is looked for, and it poisons everything
# downstream: the spending breakdown is summed from product lines, so one
# missed discount inflates a category for ever, and purchase_history is
# append-only, so the wrong unit price becomes the price trend.
#
# So the sum is checked against the total on the receipt, which is the one
# number on the page that is not in dispute.
#
# These two functions are pure arithmetic and hold no opinion about where
# the numbers came from. The model's proposal is checked by _apply_price_fixes
# and accepted only if it moves the sum CLOSER to the printed total - the
# prompt asks for honesty and this is what enforces it (RULE 7, RULE 11).

# Under a whole unit of currency is rounding, a deposit or a bag, not a
# missed discount. Chasing it would mean a model call per receipt.
RECONCILE_TOLERANCE = 1.0


def _lines_total(items):
    """What the product lines add up to, in the receipt's own currency.

    price is the price of ONE UNIT - the invoice prompt is explicit about
    that - so a line is price * qty. A line with no readable price adds
    nothing rather than guessing, which keeps the sum an UNDER-estimate and
    never an over-estimate built out of invented numbers.
    """
    total = 0.0
    for entry in items or []:
        if not isinstance(entry, dict):
            continue
        try:
            price = float(entry.get("price"))
        except (TypeError, ValueError):
            continue
        if price < 0:
            continue
        try:
            qty = float(entry.get("qty"))
        except (TypeError, ValueError):
            qty = 1.0
        if qty <= 0:
            qty = 1.0
        total += price * qty
    return round(total, 2)


def _apply_price_fixes(items, fixes, receipt_total):
    """Rebuild the item list with corrected unit prices.

    Returns (new_items, applied_count). The original list is never mutated:
    the caller compares the two sums and keeps whichever is closer to the
    printed total, which it cannot do if the first one has been overwritten.

    Every fix is checked before it is used:

      - the index must point at a line that exists
      - the price must be a real, non-negative number
      - the price must not exceed the receipt total, because a single unit
        costing more than the whole basket is a misread, not a correction
      - one fix per line; a second one for the same index is ignored

    None of this decides whether the fixes are RIGHT. That is the caller's
    job and it has an arithmetic test for it.
    """
    if not isinstance(items, list) or not fixes:
        return items, 0
    try:
        ceiling = abs(float(receipt_total))
    except (TypeError, ValueError):
        ceiling = 0.0
    out = [dict(it) if isinstance(it, dict) else it for it in items]
    seen = set()
    applied = 0
    for fix in fixes if isinstance(fixes, list) else []:
        if not isinstance(fix, dict):
            continue
        try:
            idx = int(fix.get("index"))
            price = float(fix.get("price"))
        except (TypeError, ValueError):
            continue
        if idx < 0 or idx >= len(out) or idx in seen:
            continue
        if price < 0 or (ceiling and price > ceiling):
            continue
        if not isinstance(out[idx], dict):
            continue
        seen.add(idx)
        out[idx]["price"] = price
        applied += 1
    return out, applied


# [ADDED v2026.10.4] A category name the model translated, mapped back.
#
# db_items_categories holds English identifiers and the panel shows them
# through cat_<Name> keys, so "Baby Supplies" reads as its Hebrew label on
# screen. A model answering in Hebrew sends the label, which matches no
# identifier, and the item ends with no category.
#
# The prompt now says not to translate them. This is the half that does not
# depend on the model obeying (RULE 7), and it is RULE 20's pipeline: the
# answer is brought back to the canonical English BEFORE anything validates
# or writes it.
#
# The mapping is the panel's own: the same translations.csv, read through
# the loader the shopping agent already has rather than a second copy of it
# (RULE 33d). Every language column is searched, so the user's language
# does not have to be threaded down here - and a label that would map to
# two different identifiers is dropped rather than guessed (RULE 31).
def _build_label_map(cat_map, translations):
    """{translated label: canonical name} for categories and sub-categories."""
    cats, subs = {}, {}

    def add(target, canonical, prefix):
        entry = translations.get(prefix + _slug(canonical)) or {}
        for label in entry.values():
            key = str(label or "").strip().casefold()
            if not key or key == str(canonical).casefold():
                continue
            if key in target and target[key] != canonical:
                # Two identifiers share a label in some language. Neither
                # can be chosen safely, so the label stops being usable.
                target[key] = None
                continue
            target.setdefault(key, canonical)

    for cat, sub_map in (cat_map or {}).items():
        add(cats, cat, "cat_")
        for sub in (sub_map or {}):
            add(subs, sub, "sub_")
    return ({k: v for k, v in cats.items() if v},
            {k: v for k, v in subs.items() if v})


def _canonical_name(label_map, value):
    """The identifier a translated name stands for, or the value unchanged."""
    key = str(value or "").strip().casefold()
    if not key:
        return value
    return (label_map or {}).get(key, value)


# [ADDED v2026.10.2] What a scanned item may actually be filed under.
#
# Rules 3a and 3b of the invoice prompt say the model must use the closest
# existing category, never invent a top-level one, and propose a new
# sub-category only when nothing is close. That is prompt text, and a prompt
# is not a control (RULE 7). Nothing checked the answer, so:
#
#   * an invented sub-category was written onto the item AND registered into
#     db_items_categories by async_register_subcategory_if_new, which every
#     write path reaches. That is where the junk entries came from.
#   * an invented top-level category was not registered but stayed on the
#     item, and the item card offers an item's own category as an extra
#     dropdown option - which is why it shows up as a category.
#
# Returns (category, sub_category, proposal). Only names that already exist
# are returned to be written; anything else comes back as a proposal for the
# user to accept or ignore, which is what was agreed.
def _resolve_scan_category(cat_map, raw_cat, raw_sub, item_name):
    cats = cat_map or {}
    want_cat = " ".join(str(raw_cat or "").split())
    want_sub = " ".join(str(raw_sub or "").split())

    # The stored spelling wins, so "food" and "FOOD" both become "Food" and
    # the list never gains a second entry that differs only in case.
    real_cat = ""
    for name in cats:
        if str(name).casefold() == want_cat.casefold() and want_cat:
            real_cat = str(name)
            break

    # The category is unknown, but the SUB-category it sent may be a real
    # one belonging to some category - "Frozen / Dairy" is recoverable as
    # Food / Dairy. Recovering it beats discarding both.
    if not real_cat and want_sub:
        for name, subs in cats.items():
            for sub in (subs or {}):
                if str(sub).casefold() == want_sub.casefold():
                    real_cat = str(name)
                    break
            if real_cat:
                break

    # [ADDED v2026.10.8] The model sent the hierarchy one level DOWN.
    #
    # Measured on a real database: 22 items were written with a SUB-category
    # name in the category column - category='Beverages' sub='Instant coffee'
    # where the truth is Food > Beverages, category='Snacks' sub='Chips'
    # where it is Food > Snacks, category='Dietary Supplements' sub=''.
    # Those names are not top-level categories, so they appear on the
    # dashboard breakdown as rows the Categories screen has no entry for -
    # which is what the user sees as an untranslated English row among the
    # translated ones.
    #
    # The recovery above only looks for the SUB among known subs, so it
    # rescues the case where the sub happens to be real and leaves this one.
    # Of the 22 real shapes it resolved 4; the other 18 lost both values.
    #
    # Runs only when nothing above resolved, so a genuine top-level match
    # and the existing sub-based recovery both still win first. The name the
    # model put in the sub field is dropped rather than proposed: the item
    # is now correctly filed and that string was a product description
    # ("Instant coffee", "Croissants"), not a sub-category anyone wants
    # opened. No new top-level category is ever created here (RULE 22).
    if not real_cat and want_cat:
        # EXACTLY ONE parent, or nothing. 42 of the 108 sub-category names in
        # a real installation exist under more than one category -
        # "Accessories" under seven - and "General" is the default sub every
        # new top-level category is given (RULE 22), so it is ambiguous by
        # design. Taking the first match would file the item by dictionary
        # order, which is a guess (RULE 31). Two of the names actually seen
        # in the wild, "Personal Hygiene" and "Paper Products", have two
        # parents each; those stay unresolved, which leaves the item
        # uncategorised - visible and fixable - rather than silently wrong.
        owners = [str(name) for name, subs in cats.items()
                  for sub in (subs or {})
                  if str(sub).casefold() == want_cat.casefold()]
        if len(set(owners)) == 1:
            real_cat, want_sub = owners[0], want_cat

    real_sub = ""
    if real_cat and want_sub:
        for sub in (cats.get(real_cat) or {}):
            if str(sub).casefold() == want_sub.casefold():
                real_sub = str(sub)
                break

    # What is left over is a proposal, not a category. The sub-category is
    # the interesting one: a rejected TOP-LEVEL name is never proposed,
    # because opening one is the user's decision and the model has already
    # shown it will invent them (RULE 22).
    proposal = ""
    if want_sub and not real_sub:
        # A sub-category that is really the product name is not a proposal.
        # "Cucumbers" on an item called Cucumbers says nothing; it is the
        # model restating the item. name_matches_query is the same two-way
        # word test the rest of the app uses, so this works in Hebrew too,
        # where a word carries its prepositions (RULE 33d).
        if not name_matches_query(item_name, want_sub):
            proposal = want_sub
    return real_cat, real_sub, proposal


def _clean_category_suggestion(raw, existing_names):
    """The name the scanner would open, or None if it is not usable."""
    name = str(raw or "").strip()
    if not name or not _CATEGORY_NAME.match(name):
        return None
    # A proposal to open a category that already exists is not a proposal -
    # it is the model restating where the item has already been filed.
    if name.casefold() in existing_names:
        return None
    return name

# [ADDED v2026.9.20] Find the shape list in whatever the model answered.
#
# The prompt asks for {"shapes": [...]}, and asking is not getting. Models
# reply with a bare list, or wrap it under the name the OTHER drawing prompt
# uses (icon_spec), or under spec. Every one of those was read as 'nothing
# came back', and the user saw a button that did nothing - with the reason
# nowhere but a debug line.
#
# This only LOCATES the list. It does not validate a single value: whatever
# it finds still goes through validate_icon_spec, which rebuilds the spec
# field by field from a fixed allow-list (RULE 7, RULE 11). Reading a
# different key cannot widen what is accepted.
def _shapes_from_reply(parsed):
    if isinstance(parsed, list):
        return parsed
    if not isinstance(parsed, dict):
        return None
    for key in ("shapes", "icon_spec", "spec", "icon", "drawing"):
        value = parsed.get(key)
        if isinstance(value, list):
            return value
        # One level of nesting, for {"icon_spec": {"shapes": [...]}}.
        if isinstance(value, dict) and isinstance(value.get("shapes"), list):
            return value["shapes"]
    return None


# [ADDED v2026.9.20] The model's answer as a shape LIST, or None.
#
# safe_parse_json looks for the first balanced OBJECT, which is right for
# every other caller and wrong for this one: a reply that is a bare array
# comes back as its FIRST ELEMENT, so a drawing of twelve shapes arrived as
# one circle - or, once the wrapper was missing too, as nothing.
#
# The array is read here instead. Still only a search for the list; every
# value inside it goes through validate_icon_spec exactly as before.
def _parse_drawing_reply(raw_text):
    shapes = _shapes_from_reply(safe_parse_json(raw_text))
    if shapes is not None:
        return shapes
    cleaned = re.sub(r"```json\s*|```\s*", "", str(raw_text or "")).strip()
    start, end = cleaned.find("["), cleaned.rfind("]")
    if start == -1 or end <= start:
        return None
    try:
        value = json.loads(cleaned[start:end + 1])
    except Exception:
        return None
    return value if isinstance(value, list) else None


DRAW_ICON_MAX_DESCRIPTION = 200


# [ADDED v2026.9.27 | 2026-09-27] Create a box and answer with its id.
#
# A websocket command rather than a service because the caller needs the new
# id back: a service returns nothing, so a panel that created a box through
# one could not then put anything in it without guessing which row it had
# just made. The path is normalised and repaired exactly as add_box does it,
# so a box cannot be filed under a mistyped room and lost.
@websocket_api.async_response
async def websocket_create_box(hass, connection, msg):
    """Create a box and answer with {id, box_seq, label}."""
    try:
        path = msg.get("current_path") or []
        path = await async_normalize_zone_path(hass, path)
        path = await async_repair_path_against_db(hass, path)
        box = await async_create_box(
            hass, msg.get("title"), path, msg.get("new_items"))
        if not box:
            connection.send_result(msg["id"], {"error": "box_create_failed"})
            return
        hass.bus.async_fire("home_organizer_db_update")
        connection.send_result(msg["id"], box)
    except Exception as err:
        _LOGGER.error("[HO-BOX] create failed: %s", err)
        connection.send_result(msg["id"], {"error": "box_create_failed"})


# [ADDED v2026.9.22 | 2026-09-22] The home dashboard's data, in one round trip.
#
# Not part of get_data: that is called on every navigation and is about the
# shelf you are standing in front of. This is about the house, it is read
# once when the dashboard opens, and it touches two different database files.
#
# Read-only from end to end. The only argument that changes what comes back
# is the year to show, and it is clamped on the way in and again in the
# query - a caller can move the window, never widen it.
@websocket_api.async_response
async def websocket_dashboard(hass, connection, msg):
    # [MODIFIED v2026.9.22] The year is the one thing a caller may steer.
    #
    # It is clamped here and clamped again in the query, because this is a
    # number the panel puts in a dropdown and the query builds a LIKE
    # pattern from it. Two gates on the same value is not waste when one of
    # them is the last thing before SQL (RULE 31).
    year = msg.get("year")
    try:
        days = max(1, min(365, int(msg.get("expiry_days") or 30)))
    except (TypeError, ValueError):
        days = 30
    try:
        data = await async_get_dashboard_data(hass, year=year, expiry_days=days)
        # The recipes live in their own file, so they are fetched by the
        # module that owns them rather than joined across two databases.
        data["recipes"] = await recipes_db.async_dashboard_stats(hass)
        # [REMOVED v2026.9.22] The expense-category list went out with this
        # payload for an editor on the receipts screen that was never built.
        # Nothing read it, so it was a database round trip per dashboard
        # open for a key no code touched (RULE 33d). async_get_expense_
        # categories itself stays - the scan path uses it on every receipt.
        connection.send_result(msg["id"], data)
    except Exception as err:
        _LOGGER.error("[HO-DASH] %s", err)
        connection.send_result(msg["id"], {"error": "dashboard_failed"})


# [ADDED v2026.12.27] "Something changed" for the dashboard cards.
#
# The panel learns of a change by subscribing to home_organizer_db_update on
# the event bus, and Home Assistant allows that only to administrators: a
# custom event is not on its allow-list. A card on a dashboard has to refresh
# for every household member who can see it, so this command forwards the
# fact of the event - and nothing else. The payload is a constant; no field of
# the event, which in any case carries none, reaches the client. Every caller
# is a logged-in user who can already read all of it with get_data.
#
# The listener is stored in connection.subscriptions, so Home Assistant
# removes it when the card unsubscribes and when the connection closes.
@callback
def websocket_subscribe_updates(hass, connection, msg):
    @callback
    def forward(_event):
        connection.send_message(
            websocket_api.event_message(msg["id"], {"changed": True}))

    connection.subscriptions[msg["id"]] = hass.bus.async_listen(
        DB_UPDATE_EVENT, forward)
    connection.send_result(msg["id"])


# [ADDED v2026.12.27] Take items off the shopping list, or put them back.
#
# The answer is {"changed": [ids]} - the ids the database actually changed,
# which can be fewer than were sent (one restocked meanwhile, one already
# back). The card shows a row as gone only when its id is in there, so a
# write that did not happen is never reported as done (RULE 10). A failure
# answers {"error": ...} and nothing is reported changed.
#
# Open to every logged-in user, as the shopping tick (update_stock) is: the
# card is for the household. It writes one column of rows that are already
# on the list; it can neither delete an item nor change a quantity.
@websocket_api.async_response
async def websocket_shopping_dismiss(hass, connection, msg):
    ids = list(dict.fromkeys(msg["item_ids"]))   # once each, in order
    try:
        changed = await async_set_shopping_dismissed(
            hass, ids, msg["dismissed"])
    except Exception as err:
        _LOGGER.error("Shopping list dismissal failed: %s", err)
        connection.send_result(msg["id"], {"error": "shopping_dismiss_failed"})
        return
    if changed:
        hass.bus.async_fire(DB_UPDATE_EVENT)
    connection.send_result(msg["id"], {"changed": changed})


@websocket_api.async_response
async def websocket_draw_item_icon(hass, connection, msg):
    # [MODIFIED v2026.9.22] Two kinds of target, one drawing path.
    #
    # An item is named by its id. A room or a shelf has no id - it is a name
    # in a level column, and its picture lives on a hidden marker row - so it
    # arrives as a name and a path and is resolved here. Everything after
    # this point is identical for both, which is the point: there is one
    # place that talks to the model and one that writes the result.
    item_id = msg.get("item_id")
    folder_name = str(msg.get("folder_name") or "").strip()
    if item_id:
        kind = "item"
        naming = await async_get_item_naming(hass, item_id)
        subject = (naming or {}).get("name") or ""
    elif folder_name:
        kind = "place"
        item_id = await async_folder_marker_id(hass, folder_name,
                                               msg.get("current_path"))
        naming = {"name": folder_name} if item_id else None
        subject = folder_name
    else:
        naming = None
        subject = ""
        kind = "item"
    if not naming or not item_id:
        connection.send_result(msg["id"], {"error": "unknown_item"})
        return

    # The user's own words about their own item. Trimmed to a sentence: this
    # is a hint for a drawing, and a long one is either a mistake or an
    # attempt to make the prompt into something else. Either way the ANSWER
    # is what is constrained - only numbers survive validation below.
    description = str(msg.get("description") or "").strip()
    description = description[:DRAW_ICON_MAX_DESCRIPTION]
    if not description:
        description = subject

    entries = hass.config_entries.async_entries(DOMAIN)
    if not entries:
        connection.send_result(msg["id"], {"error": "no_ai"})
        return

    prompt = get_icon_draw_prompt(subject, description, kind)
    res_text, err = await safe_smart_router(hass, entries[0], prompt)
    if err or not res_text:
        # The message is logged, not returned. A provider error can carry a
        # URL or a key fragment, and this one is on its way to a browser
        # (RULE 14).
        _LOGGER.warning("[HO-ICON] Drawing an icon failed: %s", err)
        connection.send_result(msg["id"], {"error": "no_ai"})
        return

    spec = validate_icon_spec(_parse_drawing_reply(res_text))
    if not spec:
        # Nothing drawable came back. The item keeps whatever it had rather
        # than losing its picture to a blank one (RULE 31, fail closed).
        #
        # [MODIFIED v2026.9.20] WARNING, with the reply. This was debug and
        # silent, so a model that answered in a shape nobody expected looked
        # from the outside like a button that did nothing at all. The text is
        # the model's own words about a drawing - no key, no URL, no user
        # data - and it is capped so a runaway answer cannot fill the log.
        _LOGGER.warning(
            "[HO-ICON] Nothing drawable for item %s. The model answered: %s",
            item_id, str(res_text)[:400],
        )
        connection.send_result(msg["id"], {"error": "not_drawable"})
        return

    stored = {"shapes": spec}
    if not await async_set_item_icon(
        hass, item_id, json.dumps(stored, ensure_ascii=False)
    ):
        connection.send_result(msg["id"], {"error": "unknown_item"})
        return

    hass.bus.async_fire("home_organizer_db_update")
    _LOGGER.info("[HO-ICON] Drew a new icon for item %s (%d shapes).",
                 item_id, len(spec))
    connection.send_result(msg["id"], {"icon_spec": stored})


async def async_setup(hass: HomeAssistant, config: dict) -> bool:
    return True

def _storage_method(entry):
    """[ADDED v2026.10.13] www or media - the options first, since it can be
    changed after installation, and the setup answer otherwise. Setup and
    uninstall both ask here, so the two cannot disagree (RULE 33d)."""
    return entry.options.get(
        CONF_STORAGE_METHOD,
        entry.data.get(CONF_STORAGE_METHOD, STORAGE_METHOD_WWW))


# [ADDED v2026.10.13] The Repairs entry for a network images folder that is
# not connected. Its id is also its translation key in strings.json.
IMAGES_ISSUE = "images_folder_unavailable"


def _report_images_folder(hass, paths, ready):
    """Say so in Repairs while the images folder is a network folder that
    is not connected, and remove the entry once it is.

    A NAS that is switched off is an ordinary event, and a log line nobody
    reads is not how anyone finds out why the pictures are gone and why a new
    photo was not kept.
    """
    if paths.get("images_mount") and not ready:
        _LOGGER.error(
            "Home Organizer: the network folder %s chosen for the images and "
            "receipts is not connected. Their files cannot be shown or saved "
            "until it is, and nothing is written to the Home Assistant disk "
            "in its place. Reload Home Organizer once it is connected.",
            paths["images_mount"])
        ir.async_create_issue(
            hass, DOMAIN, IMAGES_ISSUE, is_fixable=False,
            severity=ir.IssueSeverity.WARNING,
            translation_key=IMAGES_ISSUE,
            translation_placeholders={"folder": paths["images_mount"]})
    else:
        ir.async_delete_issue(hass, DOMAIN, IMAGES_ISSUE)


async def _async_follow_images_folder(hass, paths, fresh):
    """Bring the images into a newly chosen folder.

    app_settings records which folder HOLDS the images. When the option names
    another one, every image is copied across - in the background, because
    thousands of photos over a network share take a while and setup must not
    wait for them - and the record moves only once the copy has finished. A
    copy that cannot finish, because a network folder on either side is not
    connected, records nothing, and the next start tries again.

    Nothing is deleted: the old folder is left for the user to remove once
    every picture shows, which the log says. A FRESH installation has nothing
    of its own to bring, so it only records the folder - the same rule as its
    recipes (storage.prepare_media_sync).
    """
    want = paths["images_location"]
    try:
        have = await async_get_setting(hass, storage.IMAGES_SETTING)
        if have is None:
            # Never recorded: the images are where they always were.
            have = storage.IMAGES_LOCAL
        if have == want:
            return
        if not fresh:
            src_dir, src_mount = storage.files_folder(paths, have, "images")
            try:
                copied = await hass.async_add_executor_job(
                    storage.copy_images_sync, src_dir, src_mount,
                    paths["img_path"], paths["images_mount"])
            except OSError as err:
                _LOGGER.error(
                    "Home Organizer: the images could not be copied to the "
                    "newly chosen folder yet (%s). Nothing was deleted, and "
                    "the next start tries again.", err)
                return
            if copied:
                _LOGGER.info(
                    "Home Organizer: copied %d images from %s to %s. The "
                    "originals were left in place; once every picture "
                    "shows, %s can be deleted to free the space.",
                    copied, src_dir, paths["img_path"], src_dir)
        await async_set_setting(hass, storage.IMAGES_SETTING, want)
    except Exception:
        _LOGGER.exception("Home Organizer: moving the images folder failed")


async def _async_follow_receipts_folder(hass, paths, fresh):
    """Move the receipts into a newly chosen folder - files and rows.

    The images' rule exactly - in the background, recorded only once done,
    nothing deleted, a FRESH installation only records - with one difference:
    a receipt row stores the full path of its file, so the move copies each
    file AND points its rows at the copy. database.async_move_receipt_files
    does both, and re-points a row only onto a copy of the same size.
    """
    want = paths["images_location"]
    try:
        have = await async_get_setting(hass, storage.RECEIPTS_SETTING)
        if have is None:
            # Never recorded: the receipts are where they always were.
            have = storage.IMAGES_LOCAL
        if have == want:
            return
        if not fresh:
            src_dir, src_mount = storage.files_folder(paths, have,
                                                      "receipts")
            try:
                moved, left = await async_move_receipt_files(
                    hass, src_dir, src_mount, paths["receipt_path"],
                    paths["receipts_mount"])
            except OSError as err:
                _LOGGER.error(
                    "Home Organizer: the receipts could not be moved to the "
                    "newly chosen folder yet (%s). Nothing was deleted, and "
                    "the next start tries again.", err)
                return
            if moved or left:
                _LOGGER.info(
                    "Home Organizer: %d receipt files copied to %s and their "
                    "receipts pointed at the copies; %d stayed where they "
                    "were (missing, or the name was taken by a different "
                    "file). The originals in %s were kept; once every "
                    "receipt opens, they can be deleted to free the space.",
                    moved, paths["receipt_path"], left, src_dir)
        await async_set_setting(hass, storage.RECEIPTS_SETTING, want)
    except Exception:
        _LOGGER.exception("Home Organizer: moving the receipts folder failed")


async def _async_follow_network_folder(hass, paths, fresh):
    """The images, then the receipts, into a newly chosen folder - one
    after the other, not side by side over the same network share."""
    await _async_follow_images_folder(hass, paths, fresh)
    await _async_follow_receipts_folder(hass, paths, fresh)


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    if entry.options.get(CONF_DEBUG): _LOGGER.setLevel(logging.DEBUG)

    frontend_folder = os.path.join(os.path.dirname(__file__), "frontend")
    
    await hass.http.async_register_static_paths([
        StaticPathConfig(
            url_path=STATIC_PATH_URL,
            path=frontend_folder,
            cache_headers=False 
        )
    ])
    
    hass.http.register_view(HOCameraUploadView(hass))
    # [ADDED v2026.9.24] The companion app scans through this one.
    hass.http.register_view(HOAppScanView(hass))
    # [ADDED v2026.10.21] And reads the household's phones through this one.
    hass.http.register_view(HOPhonesView(hass))

    hass.data.setdefault(DOMAIN, {})
    
    # [MODIFIED v2026.10.13] Every data path from ONE place.
    #
    # Only the main database and the item images used to follow the user's
    # storage choice. The recipe database always opened /config, receipts
    # always went to /config/www (receipt_path was read by the writer and
    # never set here), and the Stylist photo was hard-coded to /config/www.
    # Choosing /media therefore started the items from nothing while the old
    # recipes carried on from the other place. storage_paths decides all of
    # it; www mode comes out path-for-path as it always was.
    storage_method = _storage_method(entry)
    media_available = (
        storage_method == STORAGE_METHOD_MEDIA
        and await hass.async_add_executor_job(os.path.exists,
                                              storage.MEDIA_ROOT))
    paths = storage.storage_paths(
        hass.config.config_dir, storage_method, media_available,
        entry.options.get(CONF_IMAGES_LOCATION, storage.IMAGES_LOCAL))
    if paths["images_location_invalid"]:
        _LOGGER.warning(
            "Home Organizer: %r is not a folder name the images may use; "
            "they stay on the Home Assistant disk.",
            paths["images_location_invalid"])
    if paths["fell_back"]:
        _LOGGER.warning(
            "Home Organizer: /media was chosen but does not exist - storing "
            "everything under /config/www instead.")

    media = None
    if paths["method"] == storage.METHOD_MEDIA:
        # BEFORE either database is first opened - the order is the whole
        # point, see storage.prepare_media_sync - and in the executor,
        # because it copies files (RULE 13). A fresh installation copies
        # nothing; an existing one gets, once, what older versions kept in
        # /config on its behalf.
        media = await hass.async_add_executor_job(
            storage.prepare_media_sync, paths)
        if media["state"] == storage.STATE_FAILED:
            _LOGGER.error(
                "Home Organizer: preparing /media did not finish (%s). "
                "Nothing was moved or deleted, and the next start tries "
                "again. Until then the recipes are read from %s.",
                media["error"], media["recipes_db_path"])
        elif media["recipes_db"] or media["photos"] or media["avatars"]:
            # Logged at info, not debug: a user looking for where their
            # recipes went needs to be able to see that they were copied and
            # that the originals are still in place.
            _LOGGER.info(
                "Home Organizer: copied to /media - recipe database: %s, "
                "dish photos: %d, Stylist photos: %d. The originals in "
                "/config were left in place.",
                "yes" if media["recipes_db"] else "no", media["photos"],
                media["avatars"])
    # [MODIFIED v2026.10.13] Routes for media's own folders, and for a
    # network folder whichever method chose it. www's own folder needs none:
    # Home Assistant serves it at /local.
    if paths["method"] == storage.METHOD_MEDIA or paths["images_mount"]:
        # [MODIFIED v2026.10.13] One route at a time. A folder on a network
        # folder that is not connected cannot be served - aiohttp refuses a
        # folder that does not exist - and that must not take any other
        # route down with it. prepare_folders_sync makes the images and
        # receipts folders first, and will not make one in place of a
        # network folder that is not connected.
        ready = await hass.async_add_executor_job(
            storage.prepare_folders_sync, paths)
        routes = []
        if ready["images"]:
            routes.append((paths["url_prefix"], paths["img_path"]))
        if ready["receipts"]:
            routes.append((paths["receipt_url_prefix"],
                           paths["receipt_path"]))
        if ready["local_receipts"]:
            # Receipts still on the Home Assistant disk keep their address
            # until _async_follow_receipts_folder has moved them.
            routes.append((storage.MEDIA_RECEIPTS_URL,
                           paths["local_receipt_path"]))
        for url, folder in routes:
            try:
                await hass.http.async_register_static_paths([
                    StaticPathConfig(url_path=url, path=folder,
                                     cache_headers=False)])
            except Exception as err:
                # On a reload the route is already there and still serving.
                # A failure here must not take setup down with it.
                _LOGGER.debug("Media static path %s not re-registered: %s",
                              url, err)
        _report_images_folder(hass, paths,
                              ready["images"] and ready["receipts"])
    else:
        _report_images_folder(hass, paths, True)

    hass.data[DOMAIN]["config"] = {
        "db_path": paths["db_path"],
        # From the report when there is one: a copy that could not be made
        # leaves the recipes where they were for this run, readable.
        "recipes_db_path": (media["recipes_db_path"] if media
                            else paths["recipes_db_path"]),
        "img_path": paths["img_path"],
        "receipt_path": paths["receipt_path"],
        "url_prefix": paths["url_prefix"],
        "receipt_url_prefix": paths["receipt_url_prefix"],
        "served_roots": storage.served_roots(paths),
        "method": paths["method"],
        # [ADDED v2026.10.13] The network folder the images are on, or None.
        # Every image writer hands it to storage.ready_dir_sync.
        "images_mount": paths["images_mount"],
        # [ADDED v2026.10.13] Likewise for the receipts, which go with them.
        "receipts_mount": paths["receipts_mount"],
    }

    sidebar_translations = {
        "he": "ארגונית",
        "it": "HO-AI",
        "es": "HO-AI",
        "fr": "HO-AI",
        "ar": "المنظم",
        "en": "HO-AI"
    }

    sidebar_label = sidebar_translations.get(hass.config.language, "Home Organizer")

    # [FIXED v2026.10.1] Remove the panel before registering it again.
    #
    # async_register_panel RAISES when the url path is already taken, and the
    # try below only logs a warning - so on an integration reload the
    # registration failed quietly and the panel kept the module_url from the
    # first registration after a Home Assistant start, ?v= timestamp and all.
    # The browser then kept the cached module and every frontend change looked
    # as though it had not shipped.
    #
    # Done here as well as on unload, because an unload that failed for any
    # reason must not leave the panel pinned to an old build.
    #
    # [FIXED v2026.10.11] warn_if_unknown=False. This is a "remove it IF it
    # is there" call, and on every Home Assistant start it is not: the
    # comment that used to sit in the except below said the first-run case
    # RAISES and is quietly caught. It does not raise - async_remove_panel
    # logs "Removing unknown panel organizer" as a WARNING and returns - so
    # every restart, and every reload (unload has just removed it), wrote
    # that warning to the user's log.
    #
    # THE KEYWORD IS VERSION-BOUND, checked against Home Assistant's own
    # source rather than remembered: absent in 2024.6.0, whose signature is
    # async_remove_panel(hass, frontend_url_path); present from 2024.7.0 -
    # exactly this integration's declared minimum in hacs.json - through
    # 2026.10.1. On anything older it would raise "unexpected keyword
    # argument" and stop setup. st57 pins the minimum so it cannot be
    # lowered past 2024.7.0 without this line being looked at (RULE 4).
    try:
        frontend.async_remove_panel(hass, "organizer", warn_if_unknown=False)
    except Exception as err:
        # Not the first-run case - that returns quietly now. Only something
        # genuinely unexpected lands here, and it must not stop setup: the
        # registration below is what matters.
        _LOGGER.warning("Removing the previous panel failed: %s", err)

    try:
        await panel_custom.async_register_panel(
            hass,
            webcomponent_name="home-organizer-panel",
            frontend_url_path="organizer",
            module_url=f"{STATIC_PATH_URL}/organizer-panel.js?v={int(time.time())}",
            sidebar_title=sidebar_label, 
            sidebar_icon="mdi:package-variant-closed",
            require_admin=False
        )
    except Exception as e:
        # Not a warning to be read past: with this failing, the panel in the
        # sidebar is whatever was registered last and no frontend change can
        # reach the browser (RULE 2).
        _LOGGER.error("Panel registration FAILED - the sidebar panel will "
                      "keep its previous build until Home Assistant "
                      "restarts: %s", e)

    # [ADDED v2026.12.27] The dashboard cards, on every page of the frontend.
    #
    # A fresh ?v= per start, for the same reason the panel has one: the
    # browser must not keep an old build. The previous url is removed first,
    # or a reload of the integration would leave two entries and every page
    # would load the module twice. The module defines its elements only when
    # they are not defined yet, so a page that does load both is harmless.
    old_cards_url = hass.data[DOMAIN].pop("cards_js_url", None)
    if old_cards_url:
        try:
            frontend.remove_extra_js_url(hass, old_cards_url)
        except Exception as err:
            _LOGGER.warning("Removing the previous dashboard cards module "
                            "failed: %s", err)
    cards_url = f"{STATIC_PATH_URL}/{CARDS_MODULE}?v={int(time.time())}"
    try:
        frontend.add_extra_js_url(hass, cards_url)
        hass.data[DOMAIN]["cards_js_url"] = cards_url
    except Exception as err:
        # The panel works without them; the cards on a dashboard would show
        # Home Assistant's "custom element doesn't exist" (RULE 2).
        _LOGGER.error("Dashboard cards registration FAILED: %s", err)

    # [ADDED v2026.10.13] Whether this installation's database was there
    # before this start - asked before async_init_db creates it. A FRESH one
    # has no files of its own to move onto a network folder.
    fresh = not await hass.async_add_executor_job(
        os.path.exists, paths["db_path"])
    await async_init_db(hass)
    # [ADDED v2026.10.13] Record that the one-time /media step has run. Here,
    # after async_init_db, because app_settings has to exist to hold it -
    # and only for a step that FINISHED: a failed one stays unrecorded so the
    # next start tries again, and one already recorded is not rewritten.
    if media and media["state"] in (storage.STATE_FRESH,
                                    storage.STATE_UPGRADED):
        await async_set_setting(hass, storage.UPGRADE_SETTING,
                                storage.UPGRADE_VERSION)
    # [ADDED v2026.10.13] After async_init_db, because app_settings holds
    # which folder has the files, and in the background - see
    # _async_follow_images_folder. For www and media alike: either may use a
    # network folder now.
    entry.async_create_background_task(
        hass, _async_follow_network_folder(hass, paths, fresh),
        "home_organizer network folder")

    async_register_startup_restore(hass)
    await recipes_db.async_init(hass)

    registry = er.async_get(hass)
    allowed_action_domains = ["light", "switch", "climate", "cover", "fan", "media_player", "script", "scene"]
    static_entities = []
    
    for state in hass.states.async_all():
        if state.domain in allowed_action_domains:
            friendly_name = state.attributes.get("friendly_name", state.entity_id)
            aliases_str = ""
            entity_entry = registry.async_get(state.entity_id)
            if entity_entry and getattr(entity_entry, 'aliases', None):
                aliases_str = f", Aliases: {', '.join([str(a) for a in entity_entry.aliases])}"
            static_entities.append(f"{state.entity_id} (Name: {friendly_name}{aliases_str})")
    
    hass.data[DOMAIN]["static_devices_str"] = "\n".join(static_entities) if static_entities else "No actionable devices found."

    async def handle_voice_command(call: ServiceCall):
        user_message = call.data.get("text", "")
        lang_code = call.data.get("language", hass.config.language)
        
        # [FIXED v2026.9.20] One session per PERSON, not one for the house.
        #
        # This keyed the conversation by conversation_id alone, and fell back
        # to the literal "default_session" when the caller gave none - which
        # most callers do. Two people cooking at once therefore shared one
        # conversation and one cooking state: the step one of them was
        # standing on, and the recipe itself, belonged to whoever spoke last.
        #
        # The authenticated caller is part of the key now, so the fallback is
        # per person rather than global.
        conv_id = call.data.get("conversation_id") or "default_session"
        voice_user_id = getattr(getattr(call, "context", None), "user_id", None)
        session_key = f"voice_{voice_user_id or 'anonymous'}_{conv_id}"
        # Declared in the schema below and never read, so a timer set by voice
        # had no phone to ring and nobody to ring it for.
        voice_device_id = call.data.get("device_id")
        
        if not user_message: return {"response": "Error: No text provided."}

        entries = hass.config_entries.async_entries(DOMAIN)
        if not entries: return {"response": "Error: Integration not loaded."}
        entry = entries[0]
        
        mode = entry.options.get(CONF_PROCESSING_MODE, entry.data.get(CONF_PROCESSING_MODE, MODE_HYBRID))

        existing_locs_str = ""
        loc_hierarchy_map = {}
        
        async def async_fetch_context():
            nonlocal existing_locs_str
            try:
                db_path = get_db_path(hass)
                catalog_map = await async_get_or_create_catalog_ids(hass)
                
                def local_quick_regex(s):
                    if not s: return s
                    m = re.match(r'^\[?(ORDER_MARKER_\d+)\]?[_\s]+(.*)', str(s))
                    if m: return f"[{m.group(1)}] {m.group(2)}"
                    return str(s)

                async with aiosqlite.connect(db_path, timeout=10.0) as db:
                    async with db.execute("SELECT DISTINCT level_1, level_2, level_3 FROM items WHERE type != 'pending'") as cc:
                        loc_prompt_list = []
                        for r in await cc.fetchall():
                            l1_raw, l2_raw, l3_raw = r[0], r[1], r[2]
                            
                            l1_clean = local_quick_regex(l1_raw) if l1_raw else None
                            l2_clean = local_quick_regex(l2_raw) if l2_raw else None
                            l3_clean = local_quick_regex(l3_raw) if l3_raw else None
                            
                            if l1_raw:
                                raw_path = [l1_raw]
                                clean_path = [l1_clean]
                                root_id_num = catalog_map.get('root', {}).get(l1_clean)
                                if not root_id_num: continue
                                alpha_id = to_alpha_id(root_id_num)
                                cat_id = alpha_id

                                if l2_raw:
                                    raw_path.append(l2_raw)
                                    clean_path.append(l2_clean)
                                    l2_id_num = catalog_map.get(l1_clean, {}).get(l2_clean)
                                    if l2_id_num:
                                        cat_id = f"{alpha_id}{l2_id_num}"
                                    
                                    if l3_raw:
                                        raw_path.append(l3_raw)
                                        clean_path.append(l3_clean)
                                        l3_id_num = catalog_map.get(f"{l1_clean}_{l2_clean}", {}).get(l3_clean)
                                        if l3_id_num:
                                            cat_id = f"{alpha_id}{l2_id_num}.{l3_id_num}"
                                
                                if cat_id not in loc_hierarchy_map:
                                    loc_hierarchy_map[cat_id] = raw_path
                                    loc_prompt_list.append(f"ID '{cat_id}': {' > '.join(clean_path)}")

                        existing_locs_str = "\n".join(loc_prompt_list)
            except Exception: pass
        
        await async_fetch_context()

        lang_map = {"en": "English", "he": "Hebrew", "it": "Italian", "es": "Spanish", "fr": "French", "ar": "Arabic"}
        target_lang = lang_map.get(lang_code, "English")

        if session_key not in ACTIVE_SESSIONS:
            ACTIVE_SESSIONS[session_key] = []

        ACTIVE_SESSIONS[session_key].append(
            {"role": "user", "content": user_message})

        # [ADDED v2026.10.1] No sous-chef here. This is the voice service,
        # not the cookbook. Stated rather than left to the default, because
        # the decision is the point and a default can be changed by someone
        # who has not read this.
        final_reply = await safe_universal_agent_loop(
            hass, entry, mode, ACTIVE_SESSIONS[session_key], target_lang,
            existing_locs_str, loc_hierarchy_map, is_voice=True,
            device_id=voice_device_id, user_id=voice_user_id,
            allow_cooking=False,
        )
        ACTIVE_SESSIONS[session_key].append(
            {"role": "assistant", "content": final_reply})

        return {"response": final_reply}

    # [ADDED v2026.8.30] Explicit schema. Previously the payload arrived
    # unvalidated from any authenticated caller.
    VOICE_COMMAND_SCHEMA = vol.Schema(
        {
            vol.Required("text"): cv.string,
            vol.Optional("language"): cv.string,
            vol.Optional("conversation_id"): cv.string,
            vol.Optional("device_id"): cv.string,
        }
    )

    hass.services.async_register(
        DOMAIN, 
        "voice_command", 
        handle_voice_command,
        schema=VOICE_COMMAND_SCHEMA,
        supports_response=SupportsResponse.OPTIONAL
    )

    try:
        websocket_api.async_register_command(
            hass,
            WS_GET_DATA, 
            websocket_get_data, 
            websocket_api.BASE_COMMAND_MESSAGE_SCHEMA.extend({
                vol.Required("type"): WS_GET_DATA,
                vol.Optional("path", default=[]): list,
                vol.Optional("search_query", default=""): str,
                vol.Optional("date_filter", default="All"): str,
                vol.Optional("shopping_mode", default=False): bool,
                # [ADDED v2026.9.27] Declared here as well as handled and sent,
                # because an undeclared key is rejected before the handler runs
                # and the toggle would appear to do nothing (RULE 33a.2).
                vol.Optional("boxes_only", default=False): bool,
            })
        )
    except Exception: pass
    
    try:
        websocket_api.async_register_command(
            hass,
            WS_GET_ALL_ITEMS,
            websocket_get_all_items,
            websocket_api.BASE_COMMAND_MESSAGE_SCHEMA.extend({
                vol.Required("type"): WS_GET_ALL_ITEMS
            })
        )
    except Exception: pass
    
    # [ADDED v2026.10.9] Cookbook: list, read, save, annotate and delete.
    #
    # One command with an "action" rather than five separate commands. These
    # all operate on the same small record and are only ever called by the
    # cookbook screen, so five registrations would be five things to keep in
    # step for no benefit.
    #
    # It hooks into recipes_db, which already stores the recipes the voice
    # assistant generates - a manually written recipe and a spoken one land in
    # exactly the same table and render in the same cookbook.
    @websocket_api.websocket_command({
        vol.Required("type"): WS_RECIPES,
        vol.Required("action"): vol.In(
            # [FIXED v2026.10.12] "update" and "check_stock" were added to
            # the handler but never to this list, so voluptuous rejected
            # them before the handler ran. The button appeared to do
            # nothing at all.
            # [ADDED v2026.9.16] "add_category" registers a chapter that has
            # no recipe in it yet. Declared here at the same time as the
            # handler and the caller, which is the whole point of this list.
            # [ADDED v2026.9.17] "confirm_edit" / "cancel_edit" answer a
            # change the assistant proposed. They carry no recipe content of
            # their own - see recipe_edits.
            ["list", "get", "save", "update", "save_notes", "delete",
             "check_stock", "add_category", "confirm_edit", "cancel_edit",
             # [ADDED v2026.9.20] "answer_timer" says yes or no to a timer
             # the assistant offered. It carries a boolean and nothing else.
             "answer_timer",
             # [ADDED v2026.9.17] Persist a recipe's emblem, and a photo
             # of the finished dish that is shown in its place.
             "set_emblem", "set_photo",
             # [ADDED v2026.9.17] Chapter housekeeping from the contents
             # page. Deleting a chapter never deletes its recipes.
             "rename_category", "delete_category",
             # [ADDED v2026.9.17] Show a recipe in the panel's language.
             "translate",
             # [ADDED v2026.10.10] The version history. "versions" lists
             # it, "restore_version" chooses which one is on screen, and
             # "delete_version" removes one - never the last.
             "versions", "restore_version", "delete_version"]
        ),
        vol.Optional("recipe_id"): vol.Any(str, None),
        # [ADDED v2026.10.10] Which version to show or remove.
        vol.Optional("version_no"): vol.Any(int, None),
        vol.Optional("version_label"): vol.Any(str, None),
        vol.Optional("language"): vol.Any(str, None),
        vol.Optional("name"): vol.Any(str, None),
        vol.Optional("prep_time"): vol.Any(str, None),
        vol.Optional("ingredients"): vol.Any(list, None),
        vol.Optional("steps"): vol.Any(list, None),
        vol.Optional("timers"): vol.Any(list, None),
        vol.Optional("tags"): vol.Any(list, None),
        vol.Optional("notes"): vol.Any(str, None),
        vol.Optional("handwritten_notes"): vol.Any(str, None),
        # [FIXED v2026.9.16] The same defect as the "update"/"check_stock" one
        # above, one level down: the save handler already read msg["category"]
        # and the shelf already sent it, but the key was never declared here.
        # A websocket schema rejects undeclared keys, so creating a recipe
        # inside a chapter failed before the handler ran. Declared now, and
        # "" is a meaningful value - it files a recipe back under Other.
        vol.Optional("category"): vol.Any(str, None),
        # [ADDED v2026.9.17] Which way a proposed change is being answered.
        # Validated against recipe_edits.ALLOWED_SCOPES in the handler; the
        # schema only says it is a string.
        vol.Optional("scope"): vol.Any(str, None),
        # [ADDED v2026.9.17] The emblem markup, and whether this write is the
        # first-open fill or a deliberate replacement.
        vol.Optional("emblem_svg"): vol.Any(str, None),
        # [ADDED v2026.9.17] A dish photo as a data URL, or null to
        # remove the one that is there.
        vol.Optional("photo"): vol.Any(str, None),
        # [ADDED v2026.9.17] Which language to translate a recipe into.
        vol.Optional("to_language"): vol.Any(str, None),
        # [ADDED v2026.9.19] Ingredients to treat as always in the house.
        vol.Optional("assume_available"): vol.Any([str], None),
        vol.Optional("stopwords"): vol.Any([str], None),
        vol.Optional("accept"): bool,
    })
    @websocket_api.async_response
    async def websocket_recipes(hass, connection, msg):
        action = msg.get("action")
        try:
            if action == "list":
                recipes = await recipes_db.async_list_all(hass, msg.get("language"))
                # The drawing can be a large base64 image. The list view only
                # needs to know whether one exists, so it is stripped here
                # rather than sending several megabytes to render a shelf.
                slim = []
                for rec in recipes:
                    entry = dict(rec)
                    entry["has_handwritten_notes"] = bool(entry.pop("handwritten_notes", None))
                    entry["image_url"] = _recipe_image_url(hass, entry.get("image_path"))
                    slim.append(entry)
                # [ADDED v2026.9.16] Chapters travel with the recipes rather
                # than on a second round trip, because the contents page
                # cannot be drawn correctly without both: a chapter holding
                # nothing appears only in this list.
                categories = await recipes_db.async_list_categories(hass)
                connection.send_result(
                    msg["id"], {"recipes": slim, "categories": categories}
                )
                return

            # [ADDED v2026.9.17] Store a recipe's emblem.
            #
            # The markup is accepted from the panel because the PANEL is what
            # draws it - recipe-emblem.js builds it from a fixed set of motifs
            # and palettes, and no recipe text goes into it. It is rejected
            # unless it looks like exactly that, so this can never become a
            # way to park arbitrary markup in the database and have it
            # rendered back later (RULE 15).
            if action == "set_emblem":
                # [MODIFIED v2026.9.17] The same sanitiser the drawn emblems
                # go through, rather than a second hand-rolled check here.
                # One gate, so the two paths cannot drift apart and the weaker
                # of them become the way in (RULE 33d).
                clean_svg = sanitize_emblem_svg(msg.get("emblem_svg"))
                if not clean_svg:
                    _LOGGER.warning("Rejected an emblem that could not be cleaned.")
                    connection.send_result(msg["id"], {"error": "Bad emblem."})
                    return
                wrote = await recipes_db.async_set_emblem(
                    hass, msg.get("recipe_id"), clean_svg)
                connection.send_result(msg["id"], {"stored": wrote})
                return

            # [ADDED v2026.9.17] A photo of the finished dish, which is
            # shown instead of the drawn emblem. The bytes are written to
            # disk and only the PATH is stored, so a large photo never sits
            # in the database or travels in a recipe listing.
            if action == "set_photo":
                photo = msg.get("photo")
                if not photo:
                    # [MODIFIED v2026.9.20] Removing it takes the FILE too.
                    #
                    # This used to clear the column and leave the picture on
                    # disk for ever. On an install where people photograph
                    # what they cook, that folder only ever grows, holding
                    # images nothing refers to any more.
                    #
                    # Order matters, and it is the same order the rest of this
                    # integration uses: the row is cleared FIRST and the file
                    # removed second. If the delete fails the result is an
                    # orphaned file, which is harmless. The other way round
                    # leaves a row pointing at a file that is gone, which
                    # shows a broken picture on the recipe every time.
                    rec_id = msg.get("recipe_id")
                    old = await recipes_db.async_get_by_id(hass, rec_id)
                    old_name = (old or {}).get("image_path")
                    await recipes_db.async_set_photo(hass, rec_id, None)
                    if old_name and not await recipes_db.async_photo_in_use(
                            hass, old_name, exclude_id=rec_id):
                        await async_delete_recipe_photo(hass, old_name)
                    hass.bus.async_fire("home_organizer_db_update")
                    connection.send_result(msg["id"], {"cleared": True})
                    return
                rec_id = msg.get("recipe_id")
                previous = await recipes_db.async_get_by_id(hass, rec_id)
                previous_name = (previous or {}).get("image_path")
                stored_path = await async_store_recipe_photo(hass, photo)
                if not stored_path:
                    connection.send_result(
                        msg["id"], {"error": "Could not store that photo."})
                    return
                await recipes_db.async_set_photo(hass, rec_id, stored_path)
                # [ADDED v2026.9.20] Setting a photo over an existing one is
                # a deletion of the old one, and leaks the same way. Only
                # after the new file is safely written and recorded, so a
                # failed write never costs the picture that was there.
                if (previous_name and previous_name != stored_path
                        and not await recipes_db.async_photo_in_use(
                            hass, previous_name, exclude_id=rec_id)):
                    await async_delete_recipe_photo(hass, previous_name)
                hass.bus.async_fire("home_organizer_db_update")
                connection.send_result(msg["id"], {"path": stored_path})
                return

            # [ADDED v2026.9.17] A recipe in the language the panel is set to,
            # translated once and then cached.
            #
            # THE ORIGINAL IS NEVER OVERWRITTEN. A translation is a separate
            # row that can be thrown away; what the user or the assistant
            # actually wrote stays exactly as it was (RULE 5).
            #
            # Four ways this declines, and every one of them answers with the
            # original rather than with nothing (RULE 31):
            #   - the recipe is already in that language
            #   - the user has edited it by hand, which locks it
            #   - the model is unavailable
            #   - the reply does not match the shape of this recipe
            if action == "translate":
                rec = await recipes_db.async_get_by_id(hass, msg.get("recipe_id"))
                if not rec:
                    connection.send_result(msg["id"], {"error": "Recipe not found."})
                    return
                target = (msg.get("to_language") or "").strip().lower()[:5]
                source = (rec.get("language") or "en").strip().lower()

                if not target or target == source:
                    connection.send_result(msg["id"], {"same_language": True})
                    return
                if rec.get("translate_lock"):
                    connection.send_result(msg["id"], {"locked": True})
                    return

                cached = await recipes_db.async_get_translation(
                    hass, rec["id"], target)
                if cached:
                    connection.send_result(msg["id"], {"translation": cached})
                    return

                lang_names = {
                    "en": "English", "he": "Hebrew", "it": "Italian",
                    "es": "Spanish", "fr": "French", "ar": "Arabic",
                    "ru": "Russian",
                }
                target_name = lang_names.get(target, target)
                payload = {
                    "name": rec.get("name"),
                    "prep_time": rec.get("prep_time"),
                    "ingredients": rec.get("ingredients") or [],
                    "steps": rec.get("steps") or [],
                }
                prompt = (
                    "Translate this recipe into " + target_name + ". "
                    "Return ONLY a JSON object with exactly these keys: "
                    "name, prep_time, ingredients, steps. "
                    "ingredients is a list of objects with name and qty. "
                    "steps is a list of strings - the SAME number of steps, "
                    "in the same order. "
                    "Translate the WORDS only. Never change a number, a "
                    "measurement, a temperature or a time: 200 g stays 200 g "
                    "and 180C stays 180C. Translate a unit word only where "
                    + target_name + " normally writes it differently. "
                    "No commentary and no code fence."
                    "\n\n" + json.dumps(payload, ensure_ascii=False)
                )

                res_text, err = await safe_smart_router(hass, entry, prompt)
                if err or not res_text:
                    _LOGGER.info("Recipe translation unavailable: %s", err)
                    connection.send_result(msg["id"], {"unavailable": True})
                    return

                parsed = safe_parse_json(res_text)
                # Checked before anything is stored. A reply that drops or
                # invents steps is not a translation of THIS recipe, and a
                # recipe with steps missing is worse than one in the wrong
                # language (RULE 11 - model output is not trusted).
                if (not isinstance(parsed, dict)
                        or not isinstance(parsed.get("steps"), list)
                        or len(parsed["steps"]) != len(payload["steps"])):
                    _LOGGER.warning(
                        "Recipe translation refused: the reply did not match "
                        "the recipe's shape."
                    )
                    connection.send_result(msg["id"], {"unavailable": True})
                    return

                clean = {
                    "name": str(parsed.get("name") or rec["name"]),
                    "prep_time": parsed.get("prep_time") or rec.get("prep_time"),
                    "ingredients": parsed.get("ingredients") or [],
                    "steps": [str(x) for x in parsed["steps"]],
                }
                await recipes_db.async_put_translation(
                    hass, rec["id"], target, clean)
                clean["translated"] = True
                connection.send_result(msg["id"], {"translation": clean})
                return

            if action == "rename_category":
                ok = await recipes_db.async_rename_category(
                    hass, msg.get("category"), msg.get("name"))
                hass.bus.async_fire("home_organizer_db_update")
                connection.send_result(msg["id"], {"renamed": ok})
                return

            # Removing a chapter moves its recipes to "Other". It never
            # deletes them - a shelf is a label, the recipes are the data.
            if action == "delete_category":
                moved = await recipes_db.async_delete_category(
                    hass, msg.get("category"))
                hass.bus.async_fire("home_organizer_db_update")
                connection.send_result(msg["id"], {"moved": moved})
                return

            if action == "add_category":
                ok = await recipes_db.async_add_category(hass, msg.get("category"))
                connection.send_result(msg["id"], {"added": ok})
                return

            # [ADDED v2026.9.17] Answer a change the assistant proposed.
            #
            # This is the execution boundary. Note what it does NOT do: it
            # takes no ingredients and no steps from the caller. The content
            # comes only from the proposal frozen when it was suggested, so
            # what gets written is exactly what the user was shown, and a
            # crafted message cannot smuggle different content past the
            # confirmation (RULE 7, RULE 11).
            if action in ("confirm_edit", "cancel_edit"):
                ws_user = getattr(connection, "user", None)
                edit_user_id = getattr(ws_user, "id", None)
                recipe_id = msg.get("recipe_id")
                if not edit_user_id or not recipe_id:
                    connection.send_result(
                        msg["id"], {"error": "Unknown user or recipe."})
                    return

                if action == "cancel_edit":
                    recipe_edits.clear(edit_user_id, recipe_id)
                    connection.send_result(msg["id"], {"cancelled": True})
                    return

                outcome = await recipe_edits.async_apply(
                    hass, edit_user_id, recipe_id, msg.get("scope")
                )
                if not outcome.get("error"):
                    _absorb_applied_edit(edit_user_id, recipe_id, outcome)
                connection.send_result(msg["id"], outcome)
                return

            if action == "get":
                rec = await recipes_db.async_get_by_id(hass, msg.get("recipe_id"))
                if rec:
                    rec = dict(rec)
                    rec["image_url"] = _recipe_image_url(hass, rec.get("image_path"))
                    # [ADDED v2026.10.11] The newest version number, beside
                    # active_version (which one is on screen). The save
                    # button is numbered after the NEWEST: once an older
                    # version has been chosen, those two differ.
                    rec["latest_version"] = await recipes_db.async_latest_version(
                        hass, rec.get("id"))
                connection.send_result(msg["id"], {"recipe": rec})
                return

            if action == "save":
                name = (msg.get("name") or "").strip()
                if not name:
                    connection.send_result(
                        msg["id"], {"error": "A recipe needs a name."}
                    )
                    return
                rid, result = await recipes_db.async_save(
                    hass,
                    name,
                    msg.get("ingredients") or [],
                    msg.get("steps") or [],
                    msg.get("timers") or [],
                    language=msg.get("language") or "en",
                    tags=msg.get("tags") or [],
                    notes=msg.get("notes"),
                    # Written by hand in the panel, so this is the one place
                    # source_type is 'manual'.
                    source_type="manual",
                    recipe_id=msg.get("recipe_id"),
                    prep_time=msg.get("prep_time"),
                    category=msg.get("category"),
                )
                # [ADDED v2026.9.17] Written by hand, so automatic translation
                # stops here for good. What the user typed is the recipe now,
                # and no machine may rewrite it afterwards.
                await recipes_db.async_lock_translation(hass, rid)
                hass.bus.async_fire("home_organizer_db_update")
                connection.send_result(msg["id"], {"recipe_id": rid, "result": result})
                return

            if action == "update":
                # Editing an existing recipe: ingredients and steps replace
                # what was there, everything else is preserved.
                #
                # Separate from "save" because save always writes
                # source_type='manual' - a user adding a step to a recipe the
                # assistant generated should not have it relabelled as theirs,
                # and the drawing must survive the edit.
                rec = await recipes_db.async_get_by_id(hass, msg.get("recipe_id"))
                if not rec:
                    connection.send_result(msg["id"], {"error": "Recipe not found."})
                    return
                rid, result = await recipes_db.async_save(
                    hass,
                    (msg.get("name") or rec["name"]).strip(),
                    msg.get("ingredients") if msg.get("ingredients") is not None
                        else rec["ingredients"],
                    msg.get("steps") if msg.get("steps") is not None
                        else rec["steps"],
                    rec["timers"],
                    language=rec["language"],
                    tags=rec["tags"],
                    notes=msg.get("notes") if msg.get("notes") is not None
                        else rec["notes"],
                    source_type=rec["source_type"],
                    recipe_id=rec["id"],
                    prep_time=msg.get("prep_time"),
                    category=msg.get("category"),
                    # [MODIFIED v2026.10.11] async_save takes the version
                    # now; this only says what to call it.
                    version_label=msg.get("version_label"),
                )
                # [ADDED v2026.9.17] An edit locks the recipe against
                # automatic translation, and drops the cached translations -
                # they describe text that no longer exists.
                #
                # Only a CONTENT edit does this. Moving a recipe to another
                # chapter also comes through here, so the lock is skipped
                # when neither the words nor the steps were touched.
                if (msg.get("ingredients") is not None
                        or msg.get("steps") is not None
                        or msg.get("name") is not None
                        or msg.get("notes") is not None
                        or msg.get("prep_time") is not None):
                    await recipes_db.async_lock_translation(hass, rec["id"])
                    # [MODIFIED v2026.10.11] The two version snapshots that
                    # stood here moved INTO async_save. They lived in this
                    # one caller, so an assistant edit approved through
                    # recipe_edits - which calls async_save directly - saved
                    # its change and made no version at all.
                hass.bus.async_fire("home_organizer_db_update")
                connection.send_result(msg["id"], {"recipe_id": rid, "result": result})
                return

            if action == "versions":
                connection.send_result(msg["id"], {
                    "versions": await recipes_db.async_list_versions(
                        hass, msg.get("recipe_id")),
                })
                return

            if action == "restore_version":
                # Choosing which version is on screen. Nothing is deleted
                # and no new version is written - this is not an edit.
                ok = await recipes_db.async_restore_version(
                    hass, msg.get("recipe_id"), msg.get("version_no"))
                if ok:
                    hass.bus.async_fire("home_organizer_db_update")
                connection.send_result(msg["id"], {"ok": bool(ok)})
                return

            if action == "delete_version":
                # The outcome is returned AND logged, because a refusal has
                # to be distinguishable from a delete that did nothing
                # (RULE 10).
                res = await recipes_db.async_delete_version(
                    hass, msg.get("recipe_id"), msg.get("version_no"))
                if res.get("ok"):
                    _LOGGER.info(
                        "recipe %s: version %s deleted, now showing %s",
                        msg.get("recipe_id"), msg.get("version_no"),
                        res.get("active"))
                    hass.bus.async_fire("home_organizer_db_update")
                else:
                    _LOGGER.warning(
                        "recipe %s: version %s NOT deleted (%s). Nothing "
                        "was changed.", msg.get("recipe_id"),
                        msg.get("version_no"), res.get("reason"))
                connection.send_result(msg["id"], res)
                return

            if action == "check_stock":
                # Which ingredients are in the house, and where.
                rec = await recipes_db.async_get_by_id(hass, msg.get("recipe_id"))
                ingredients = (msg.get("ingredients")
                               if msg.get("ingredients") is not None
                               else (rec or {}).get("ingredients") or [])
                # [ADDED v2026.9.19] The staples the panel says to assume.
                # They arrive as words in the user's own language, read from
                # the translation file, because an English list here could
                # never recognise the ingredient names people actually write.
                report = await async_check_ingredients(
                    hass, ingredients, msg.get("assume_available"),
                    msg.get("stopwords"))
                connection.send_result(msg["id"], {"report": report})
                return

            if action == "save_notes":
                # The drawing layer only. Saved on its own so scribbling in the
                # kitchen never rewrites the recipe text.
                rec = await recipes_db.async_get_by_id(hass, msg.get("recipe_id"))
                if not rec:
                    connection.send_result(msg["id"], {"error": "Recipe not found."})
                    return
                await recipes_db.async_save(
                    hass, rec["name"], rec["ingredients"], rec["steps"],
                    rec["timers"], language=rec["language"], tags=rec["tags"],
                    notes=rec["notes"], source_type=rec["source_type"],
                    recipe_id=rec["id"],
                    handwritten_notes=msg.get("handwritten_notes"),
                )
                connection.send_result(msg["id"], {"saved": True})
                return

            if action == "answer_timer":
                # [ADDED v2026.9.20] The buttons under an offered timer.
                #
                # The panel sends a boolean. The minutes and the label are
                # read back from the session the offer was written into, so
                # the answer cannot change what it is answering (RULE 7) -
                # the same shape as confirm_edit.
                timer_user = getattr(getattr(connection, "user", None), "id", None)
                timer_session = ACTIVE_SESSIONS.get(
                    f"web_session_{timer_user or 'anonymous'}")
                if not timer_session:
                    connection.send_result(
                        msg["id"], {"error": "Nothing to answer."})
                    return
                if not msg.get("accept"):
                    state_manager.clear_state(
                        timer_session, state_manager.TIMER_OFFER_KEY)
                    connection.send_result(msg["id"], {"timer": "declined"})
                    return
                text = await cooking_agent.async_schedule_offered_timer(
                    hass, timer_session, timer_user)
                connection.send_result(
                    msg["id"], {"timer": "set", "message": text})
                return

            if action == "delete":
                # [MODIFIED v2026.9.20] The recipe's photo goes with it.
                # Deleting the recipe is the clearest case of all: nothing
                # will ever refer to that picture again.
                rec_id = msg.get("recipe_id")
                doomed = await recipes_db.async_get_by_id(hass, rec_id)
                doomed_photo = (doomed or {}).get("image_path")
                await recipes_db.async_delete(hass, rec_id)
                if doomed_photo and not await recipes_db.async_photo_in_use(
                        hass, doomed_photo, exclude_id=rec_id):
                    await async_delete_recipe_photo(hass, doomed_photo)
                hass.bus.async_fire("home_organizer_db_update")
                connection.send_result(msg["id"], {"deleted": True})
                return

        except Exception as err:
            _LOGGER.error("recipes '%s' failed: %s", action, err)
            connection.send_result(msg["id"], {"error": str(err)})

    try:
        websocket_api.async_register_command(hass, websocket_recipes)
    except Exception:
        pass

    # [ADDED v2026.9.12] Receipts table.
    #
    # A read-only query, so it is a websocket command rather than a service:
    # services are for actions that change state and show up in the HA service
    # list, which a table refresh has no business appearing in.
    @websocket_api.websocket_command({
        vol.Required("type"): WS_LIST_RECEIPTS,
        vol.Optional("vendor"): vol.Any(str, None),
        vol.Optional("date_from"): vol.Any(str, None),
        vol.Optional("date_to"): vol.Any(str, None),
        vol.Optional("receipt_id"): vol.Any(int, None),
    })
    @websocket_api.async_response
    async def websocket_list_receipts(hass, connection, msg):
        try:
            # A receipt_id asks for one document with its pages, which is what
            # the viewer needs; without it the filtered list is returned.
            if msg.get("receipt_id"):
                # [MODIFIED v2026.9.21] Pages and items come back together.
                #
                # Both are wanted at the same moment - the table opens under
                # the header and the viewer opens from the same row - so one
                # round trip is fewer moving parts than two.
                pages = await async_get_receipt_pages(hass, msg["receipt_id"])
                items = await async_get_receipt_items(hass, msg["receipt_id"])
                connection.send_result(msg["id"], {"pages": pages, "items": items})
                return
            data = await async_list_receipts(
                hass,
                vendor=msg.get("vendor"),
                date_from=msg.get("date_from"),
                date_to=msg.get("date_to"),
            )
            connection.send_result(msg["id"], data)
        except Exception as err:
            _LOGGER.error("list_receipts failed: %s", err)
            connection.send_result(msg["id"], {"receipts": [], "vendors": [],
                                               "totals": {}})

    try:
        websocket_api.async_register_command(hass, websocket_list_receipts)
    except Exception:
        pass


    try:
        websocket_api.async_register_command(
            hass,
            WS_AI_CHAT,
            websocket_ai_chat,
            websocket_api.BASE_COMMAND_MESSAGE_SCHEMA.extend({
                vol.Required("type"): WS_AI_CHAT,
                vol.Optional("message", default=""): str,
                # [MODIFIED v2026.9.8] A list is accepted so a long receipt
                # photographed in several parts arrives as one request.
                # A bare string is still valid, so nothing that already
                # sends a single image needs to change.
                vol.Optional("image_data"): vol.Any(str, [str], None),
                vol.Optional("mime_type", default="image/jpeg"): str,
                vol.Optional("language", default="en"): str,
                # [ADDED v2026.9.17] "speak this reply on my phone".
                #
                # Set by the panel only when its own speech engine is
                # missing, which on Android is always - the WebView has no
                # window.speechSynthesis. The panel speaks locally when it
                # can, so this never doubles up.
                vol.Optional("speak", default=False): bool,
                # [ADDED v2026.9.17] Which saved recipe this chat is about.
                # Declared here at the same time as the handler and the
                # caller: an undeclared key is rejected before the handler
                # runs, which is how the same defect shipped once before.
                vol.Optional("recipe_id"): vol.Any(str, None),
            })
        )
    except Exception: pass
    
    try:
        websocket_api.async_register_command(
            hass,
            WS_LOOKUP_BARCODE,
            websocket_lookup_barcode,
            websocket_api.BASE_COMMAND_MESSAGE_SCHEMA.extend({
                vol.Required("type"): WS_LOOKUP_BARCODE,
                vol.Required("barcode"): cv.string, 
                vol.Optional("language", default="en"): str 
            })
        )
        # [ADDED v2026.10.5] The schema, the handler and the caller have to
        # agree or voluptuous rejects the message before the handler runs
        # and the sheet does nothing with no error anywhere (RULE 33a.2).
        websocket_api.async_register_command(
            hass,
            WS_LOCATIONS_WIZARD,
            websocket_locations_wizard,
            websocket_api.BASE_COMMAND_MESSAGE_SCHEMA.extend({
                vol.Required("type"): WS_LOCATIONS_WIZARD,
                vol.Optional("action"): vol.In(
                    ["get", "save", "apply", "scan_cleanup"]),
                vol.Optional("profile"): vol.Any(dict, None),
            }),
        )
        websocket_api.async_register_command(
            hass,
            WS_BARCODE_SOURCES,
            websocket_barcode_sources,
            websocket_api.BASE_COMMAND_MESSAGE_SCHEMA.extend({
                vol.Required("type"): WS_BARCODE_SOURCES,
                vol.Optional("sources"): vol.Any([dict], None),
            })
        )
    except Exception: pass 
    
    try:
        websocket_api.async_register_command(
            hass,
            WS_SAVE_AVATAR,
            websocket_save_avatar,
            websocket_api.BASE_COMMAND_MESSAGE_SCHEMA.extend({
                vol.Required("type"): WS_SAVE_AVATAR,
                vol.Required("image_data"): str
            })
        )
    except Exception: pass

    # [ADDED v2026.9.20] Redraw one item's icon. Two keys and nothing else:
    # which item, and what the user says it is. Declared here, handled in
    # websocket_draw_item_icon and sent by organizer-icons.js - a websocket
    # schema rejects any key it was not told about, so all three sides are
    # written together (RULE 33a.2).
    try:
        websocket_api.async_register_command(
            hass,
            WS_DRAW_ICON,
            websocket_draw_item_icon,
            websocket_api.BASE_COMMAND_MESSAGE_SCHEMA.extend({
                vol.Required("type"): WS_DRAW_ICON,
                vol.Optional("item_id"): vol.Any(int, cv.string),
                vol.Optional("folder_name"): vol.Any(str, None),
                vol.Optional("current_path"): vol.Any([str], None),
                vol.Optional("description"): vol.Any(str, None),
            })
        )
    except Exception: pass

    # [ADDED v2026.9.22] Declared, handled and called together (RULE 33a.2).
    try:
        websocket_api.async_register_command(
            hass,
            WS_DASHBOARD,
            websocket_dashboard,
            websocket_api.BASE_COMMAND_MESSAGE_SCHEMA.extend({
                vol.Required("type"): WS_DASHBOARD,
                vol.Optional("year"): vol.Any(int, None),
                vol.Optional("expiry_days"): vol.Any(int, None),
            })
        )
    except Exception: pass

    # [ADDED v2026.12.27] Declared, handled and called together - the cards
    # send exactly this type and nothing else (RULE 33a.2).
    try:
        websocket_api.async_register_command(
            hass,
            WS_SUBSCRIBE_UPDATES,
            websocket_subscribe_updates,
            websocket_api.BASE_COMMAND_MESSAGE_SCHEMA.extend({
                vol.Required("type"): WS_SUBSCRIBE_UPDATES,
            })
        )
    except Exception as err:
        _LOGGER.error("Registering %s failed - dashboard cards will not "
                      "refresh by themselves: %s", WS_SUBSCRIBE_UPDATES, err)

    # [ADDED v2026.12.27] Declared, handled and called together (RULE
    # 33a.2). Ids are whole numbers, one to SHOPPING_DISMISS_MAX of them;
    # anything else is refused before the handler runs.
    try:
        websocket_api.async_register_command(
            hass,
            WS_SHOPPING_DISMISS,
            websocket_shopping_dismiss,
            websocket_api.BASE_COMMAND_MESSAGE_SCHEMA.extend({
                vol.Required("type"): WS_SHOPPING_DISMISS,
                vol.Required("item_ids"): vol.All(
                    [vol.All(vol.Coerce(int), vol.Range(min=1))],
                    vol.Length(min=1, max=SHOPPING_DISMISS_MAX)),
                vol.Required("dismissed"): bool,
            })
        )
    except Exception as err:
        _LOGGER.error("Registering %s failed - the shopping card cannot take "
                      "items off the list: %s", WS_SHOPPING_DISMISS, err)

    # [ADDED v2026.9.27] Declared, handled and called together, because a
    # command added to the handler and not to this schema is rejected by
    # voluptuous before the handler runs - the button then does nothing at
    # all and no error surfaces (RULE 33a.2).
    try:
        websocket_api.async_register_command(
            hass,
            WS_CREATE_BOX,
            websocket_create_box,
            websocket_api.BASE_COMMAND_MESSAGE_SCHEMA.extend({
                vol.Required("type"): WS_CREATE_BOX,
                vol.Required("title"): str,
                vol.Optional("current_path"): vol.Any([str], None),
                vol.Optional("new_items"): vol.Any([str], None),
            })
        )
    except Exception: pass

    await register_services(hass, entry)
    entry.async_on_unload(entry.add_update_listener(update_listener))

    await hass.config_entries.async_forward_entry_setups(entry, ["conversation"])

    return True

async def update_listener(hass: HomeAssistant, entry: ConfigEntry):
    await hass.config_entries.async_reload(entry.entry_id)

async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    try:
        if entry.entry_id in hass.data.get(DOMAIN, {}):
            hass.data[DOMAIN].pop(entry.entry_id)
        # [MODIFIED v2026.8.26] hass.components.<x> is a deprecated accessor
        # that logs a warning on modern cores and is slated for removal.
        # Import the component module directly instead.
        #
        # [FIXED v2026.10.1] hass was missing. The signature is
        # async_remove_panel(hass, frontend_url_path), so "organizer" was
        # being passed AS hass and the path was not passed at all. The call
        # raised TypeError, the bare except swallowed it, and the panel was
        # never removed - which is why reloading the integration never
        # refreshed the frontend (RULE 33a.3).
        frontend.async_remove_panel(hass, "organizer")
    except Exception as err:
        # Logged, not swallowed. A failure nobody can see is how the line
        # above survived (RULE 2).
        _LOGGER.warning("Panel removal on unload failed: %s", err)
    # [ADDED v2026.12.27] And the dashboard cards module, so a reload does not
    # leave it registered twice.
    cards_url = hass.data.get(DOMAIN, {}).pop("cards_js_url", None)
    if cards_url:
        try:
            frontend.remove_extra_js_url(hass, cards_url)
        except Exception as err:
            _LOGGER.warning("Removing the dashboard cards module failed: %s",
                            err)
    
    await hass.config_entries.async_unload_platforms(entry, ["conversation"])
    return True

async def async_remove_entry(hass: HomeAssistant, entry: ConfigEntry) -> None:
    if entry.options.get(CONF_DELETE_ON_REMOVE, False):
        _LOGGER.info("Home Organizer: Deleting all data as requested.")
        try:
            # [MODIFIED v2026.10.13] The same paths setup uses, from the
            # same function - they were computed twice and could disagree
            # (RULE 33d). WHAT is deleted is unchanged: the main database and
            # the images folder, exactly as before. The recipe database and
            # the receipts are not added here without the user's say-so
            # (RULE 33).
            storage_method = _storage_method(entry)
            media_available = (
                storage_method == STORAGE_METHOD_MEDIA
                and await hass.async_add_executor_job(os.path.exists,
                                                      storage.MEDIA_ROOT))
            paths = storage.storage_paths(
                hass.config.config_dir, storage_method, media_available,
                entry.options.get(CONF_IMAGES_LOCATION, storage.IMAGES_LOCAL))
            db_path = paths["db_path"]
            img_path = paths["img_path"]

            # [MODIFIED v10.0.0] os.remove / shutil.rmtree are blocking disk
            # operations and were running directly on the event loop inside
            # this async function. Both the existence checks and the deletes
            # are now performed in the executor.
            def _remove_data():
                if os.path.exists(db_path):
                    os.remove(db_path)
                if os.path.exists(img_path):
                    shutil.rmtree(img_path)

            await hass.async_add_executor_job(_remove_data)
        except Exception as e:
            _LOGGER.error(f"Error deleting Home Organizer data: {e}")