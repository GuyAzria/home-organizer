// Home Organizer for Home Assistant
// Copyright (C) 2026 Guy Azria
//
// This program is free software: you can redistribute it and/or modify it
// under the terms of the GNU General Public License as published by the Free
// Software Foundation, either version 3 of the License, or (at your option)
// any later version.
//
// This program is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
// FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public License for
// more details. <https://www.gnu.org/licenses/>.
//
// [ADDED v2026.12.27 | 2026-12-13] Purpose: the Home Assistant dashboard
//   cards, listed once.
//
//   Three files need this list: ho-cards.js defines one custom element per
//   entry, ho-cards-impl.js draws them, and the settings screen in the panel
//   (pages/view-cards.js) offers them. A second copy of the list in any of
//   them is how a card ends up offered and never defined, or defined and
//   never offered (RULE 21, RULE 33d).
//
//   Nothing here is user data and nothing is read back from a dashboard:
//   a card's whole configuration is its type, so a HACS update that changes
//   this file never has anything of the user's to overwrite.
//
//   The names and descriptions are translation KEYS with their English
//   defaults, never text in another language (RULE 17, RULE 18).

export const CARD_CATALOG = Object.freeze([
  Object.freeze({
    kind: 'shopping', tag: 'home-organizer-shopping-card', icon: 'cart',
    nameKey: 'card_shopping_name', name: 'Shopping list',
    descKey: 'card_shopping_desc',
    desc: 'What is left to buy, by category. Tap the tick when it is bought.',
  }),
  Object.freeze({
    kind: 'spending', tag: 'home-organizer-spending-card', icon: 'chart',
    nameKey: 'card_spend_name', name: 'Spending',
    descKey: 'card_spend_desc',
    desc: 'The monthly spending chart from the home screen, by category.',
  }),
  Object.freeze({
    kind: 'expiring', tag: 'home-organizer-expiring-card', icon: 'hourglass',
    nameKey: 'card_expiring_name', name: 'Expiring soon',
    descKey: 'card_expiring_desc',
    desc: 'What has expired or expires in the next 30 days, and where it is.',
  }),
  Object.freeze({
    kind: 'overview', tag: 'home-organizer-overview-card', icon: 'dashboard',
    nameKey: 'card_overview_name', name: 'Home at a glance',
    descKey: 'card_overview_desc',
    desc: 'The counts from the home screen and what needs attention.',
  }),
  Object.freeze({
    kind: 'prices', tag: 'home-organizer-prices-card', icon: 'trending_up',
    nameKey: 'card_prices_name', name: 'Price watch',
    descKey: 'card_prices_desc',
    desc: 'Products whose price went up since they were last bought.',
  }),
  Object.freeze({
    kind: 'search', tag: 'home-organizer-search-card', icon: 'search',
    nameKey: 'card_search_name', name: 'Where is it?',
    descKey: 'card_search_desc',
    desc: 'Search the house and see which shelf a thing is on.',
  }),
]);

// The type a dashboard stores for one of these cards. Home Assistant looks up
// a "custom:" type as a custom element of that name, so this is the tag.
export function cardType(entry) {
  return 'custom:' + entry.tag;
}

export function cardByKind(kind) {
  return CARD_CATALOG.find(c => c.kind === kind) || null;
}
