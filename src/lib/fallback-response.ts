import {applyMichelinModeToUi} from '@/lib/michelin-mode';
import {reviewScores} from '@/lib/review-scores';
import {catalogCity, catalogPlace} from '@/lib/catalog';
import {nudgeCatalog, nudgeForText} from '@/lib/find-nudges';
import {zonesOf} from '@/lib/zones';
import {friendRankScoreForCompanions} from '@/lib/friend-graph-mock';
import {
  buildVenueOptionsTitle,
  findVenueOption,
  getVenueOptionsForIntent,
  listUniqueCatalogVenues,
  paginateVenueOptions,
  rankVenueOptions,
  MEALS,
  type Meal,
  type DietaryNeeds,
  type VenueOptionCard,
  venueInCity,
} from '@/lib/venue-options';
import {
  buildVenueListPersonalizationNote,
  dietaryQuestionForMemory,
  excludedVenueTitles,
  filterExcludedVenues,
  getUserMemory,
  memoryRankScore,
  type UserMemory,
} from '@/lib/user-memory';
import type {FriendFoodProfile} from '@/lib/friend-graph-mock';
import {
  createCommunityFriendLookup,
  effectiveCommunityCompanionIds,
  memberSocialProofForVenue,
} from '@/lib/member-taste-discovery';
import {CUISINE_OPTIONS, type TasteProfile} from '@/lib/taste-profile';
import {parseLocationFromMessage} from '@/lib/parse-location';
import {cityLabel, cityPicksPage, hasCatalogFor} from '@/lib/city-picks';

export const FALLBACK_ASLEEP_MESSAGE =
  'The agent is currently asleep, you can browse the UX in fallback mode.';

type BookingDraft = {
  intent?: string;
  /** Parts of the city picked (zones.ts ids); none means all of it. */
  zones?: string[];
  /** Lunch, dinner or late; Find checks opening hours against it. */
  meal?: Meal;
  partySize?: string;
  location?: string;
  date?: string;
  time?: string;
  venue?: string;
  dietaryNeeds?: 'none' | 'vegetarian' | 'vegan' | 'mixed' | 'pescatarian';
  venueResultsPage?: number;
  personalizationNoteShown?: boolean;
  goingWithFriendIds?: string[];
  goingWithSkipped?: boolean;
  partyDietarySummary?: string;
  searchQuery?: string;
  /** Date night's budget: 'moderate', 'upscale' (or the old 'splurge'). */
  spend?: string;
  /** "What type of place?" picks: cuisine ids, or 'recent'. */
  types?: string[];
  /** What this browser has been shown and opened (src/lib/find-history.ts),
   * sent with Find's own steps only. */
  findHistory?: {seen?: Record<string, number>; opened?: string[]};
};

const SEARCH_STOPWORDS = new Set([
  'search', 'again', 'show', 'more', 'find', 'give', 'something', 'some', 'any', 'the', 'and', 'for',
  'with', 'want', 'like', 'please', 'restaurant', 'restaurants', 'place', 'places', 'spot', 'spots',
  'options', 'other', 'others', 'different', 'instead', 'food', 'dinner', 'lunch', 'table', 'tonight',
  'what', 'about', 'how', 'can', 'you', 'get', 'try', 'maybe', 'let', 'lets', 'have', 'got', 'near',
  'around', 'nice', 'good', 'great', 'best', 'new', 'one', 'ones', 'casual', 'date', 'night', 'group',
  'business', 'michelin', 'star', 'party', 'people', 'tomorrow', 'today', 'amsterdam',
]);

const SEARCH_SYNONYMS: Record<string, string[]> = {
  seafood: ['seafood', 'fish', 'oyster', 'shellfish', 'sushi', 'crab', 'lobster'],
  fish: ['fish', 'seafood', 'oyster', 'sushi'],
  vegetarian: ['vegetarian', 'veggie', 'plant'],
  vegan: ['vegan', 'plant'],
  pasta: ['pasta', 'italian', 'trattoria'],
  pizza: ['pizza', 'italian'],
  steak: ['steak', 'grill', 'meat'],
  wine: ['wine', 'natural wine', 'bar'],
};

function searchTermsFromQuery(query: string | undefined, location: string | undefined): string[] {
  if (query == null) return [];
  const locationWords = new Set((location ?? '').toLowerCase().split(/[^a-zà-ÿ]+/));
  return query
    .toLowerCase()
    .split(/[^a-zà-ÿ]+/)
    .filter((word) => word.length >= 3 && !SEARCH_STOPWORDS.has(word) && !locationWords.has(word));
}

function venueMatchesTerms(venue: VenueOptionCard, terms: string[]): boolean {
  // Title + "Area · Cuisine" only: descriptions are full of generic words ("seating", "cosy").
  const haystack = [venue.title, venue.subtitle]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return terms.some((term) =>
    (SEARCH_SYNONYMS[term] ?? [term]).some((needle) => haystack.includes(needle)),
  );
}

/** Keyword-narrowed catalog for fallback free text; falls back to the full catalog when nothing matches. */
function catalogForSearch(
  intent: string,
  terms: string[],
  location?: string,
  zones?: string[],
): {catalog: VenueOptionCard[]; matched: boolean} {
  const intentCatalog = getVenueOptionsForIntent(intent, location, zones);
  if (terms.length === 0) return {catalog: intentCatalog, matched: false};
  const inIntent = intentCatalog.filter((venue) => venueMatchesTerms(venue, terms));
  const intentTitles = new Set(inIntent.map((venue) => venue.title.toLowerCase()));
  // Other kinds of table in the same city only: never another city's places.
  const elsewhere = listUniqueCatalogVenues().filter(
    (venue) =>
      !intentTitles.has(venue.title.toLowerCase()) && venueInCity(venue, location ?? 'Amsterdam') && venueMatchesTerms(venue, terms),
  );
  const matches = [...inIntent, ...elsewhere];
  if (matches.length > 0) return {catalog: matches, matched: true};
  return {catalog: intentCatalog, matched: false};
}

function nudgeCatalogFor(nudge: NonNullable<ReturnType<typeof nudgeForText>>, draft: BookingDraft): VenueOptionCard[] {
  const city = catalogCity(draft.location) ?? 'Amsterdam';
  const cityCatalog = listUniqueCatalogVenues().filter((venue) => catalogPlace(venue.id)?.city === city);
  const places = nudgeCatalog(nudge, getVenueOptionsForIntent(draft.intent!, draft.location, draft.zones), cityCatalog);
  return places.length > 0 ? places : getVenueOptionsForIntent(draft.intent!, draft.location, draft.zones);
}

export const FALLBACK_CAPABILITIES_MESSAGE =
  "The agent's off, so I can't answer questions right now. I can still narrow the list — try a food (\"seafood\"), an area (\"in De Pijp\") or a time (\"8pm\").";

function looksLikeQuestion(text: string): boolean {
  const trimmed = text.trim().toLowerCase();
  return (
    trimmed.endsWith('?') ||
    /^(is|are|does|do|did|can|could|would|will|should|what|how|why|when|where|which|who)\b/.test(trimmed)
  );
}

function mentionsTime(text: string): boolean {
  return /\b\d{1,2}(?::\d{2})?\s?(?:am|pm)\b/i.test(text);
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export type ClarifyOption = {id: string; label: string};

export type FallbackUi = {
  tool_status?: {name: string; target: string; status: 'complete'}[];
  interactive: Record<string, unknown>;
};

function isDraftReadyForVenues(draft?: BookingDraft): boolean {
  return draft?.intent != null && draft.partySize != null && draft.location != null && draft.time != null;
}

function fallbackIntentLabel(intent: string): string {
  const lower = intent.toLowerCase();
  if (lower.includes('date')) return 'date-night';
  if (lower.includes('michelin')) return 'Michelin-style';
  if (lower.includes('business')) return 'business dinner';
  if (lower.includes('group')) return 'group-friendly';
  return 'casual';
}

/** The first list's opening, as the agent words it: "London (Soho & Covent
 * Garden), for date night, Italian first. Open at 7:30pm on Saturday." */
function openingLine(draft: BookingDraft): string {
  const city = catalogCity(draft.location) ?? draft.location ?? 'Amsterdam';
  const parts = zonesOf(city)
    .filter((zone) => draft.zones?.includes(zone.id))
    .map((zone) => zone.label);
  const where = parts.length > 0 ? `${city} (${parts.join(', ')})` : city;
  const intent = draft.intent?.toLowerCase() ?? '';
  const kind = intent.includes('michelin')
    ? 'a Michelin table'
    : intent.includes('date')
      ? 'date night'
      : intent.includes('group')
        ? 'a group'
        : draft.meal === 'lunch'
          ? 'a casual lunch'
          : 'something casual';
  const day =
    draft.date != null ? new Date(`${draft.date}T12:00:00`).toLocaleDateString('en-GB', {weekday: 'long'}) : null;
  const on = day != null ? ` on ${day}` : '';
  const when =
    draft.meal != null
      ? // "A casual lunch" already says lunch.
        `Open ${draft.meal === 'late' ? 'late' : kind === 'a casual lunch' ? '' : `for ${draft.meal}`}${on}.`.replace('  ', ' ')
      : draft.time != null
        ? `Open at ${draft.time}${on}.`
        : '';
  // Types picked lead, the rest follow: "Japanese first".
  const types = (draft.types ?? []).map((id) =>
    id === 'recent' ? 'recently opened' : (CUISINE_OPTIONS.find((option) => option.id === id)?.label ?? id),
  );
  const first =
    types.length > 0 ? `, ${types.length === 1 ? types[0] : `${types.slice(0, -1).join(', ')} or ${types.at(-1)}`} first` : '';
  return `${where}, for ${kind}${first}. ${when}`.trim();
}

function isLocationChangeMessage(message: string): boolean {
  return parseLocationFromMessage(message) != null;
}

function mentionedCommunityMember(
  message: string,
  members: FriendFoodProfile[],
): FriendFoodProfile | undefined {
  const lower = message.toLowerCase();
  return members.find(
    (member) =>
      lower.includes(member.name.toLowerCase()) ||
      lower.includes(member.fullName.toLowerCase()),
  );
}

function isVagueFreeText(message: string): boolean {
  const lower = message.trim().toLowerCase();
  if (lower.length < 3) return true;
  if (/\b(show more|book|confirm|reserve|yes)\b/i.test(lower)) return false;
  if (/\b(no restrictions|vegetarian|vegan|mixed)\b/i.test(lower)) return false;
  if (parseLocationFromMessage(message) != null) return false;
  if (/\b(nice|good|something|somewhere|surprise|help|recommend|ideas|options|hungry)\b/i.test(lower)) {
    return true;
  }
  return lower.split(/\s+/).length <= 4;
}

function buildVenueOptionsFallbackResponse(
  draft: BookingDraft,
  message: string,
  userMemory: UserMemory,
  communityMembers: FriendFoodProfile[] = [],
  options?: {locationChanged?: boolean; scores?: Map<string, {score: number; reviews: number}>},
): {text: string; ui: FallbackUi} {
  const companionIds = effectiveCommunityCompanionIds(draft.goingWithFriendIds, communityMembers);
  const communityLookup = createCommunityFriendLookup(communityMembers);
  const dateIso = draft.date;
  const time = draft.time!;
  const showMore = /\bshow more\b/i.test(message);
  const page = showMore ? (draft.venueResultsPage ?? 1) : 0;
  // A nudge under the results ("Cheaper", "Known for wine") filters by the
  // catalog's own data rather than by keywords.
  const nudge = nudgeForText(draft.searchQuery);
  const searchTerms = nudge != null ? [] : searchTermsFromQuery(draft.searchQuery, draft.location);
  const {catalog, matched: searchMatched} =
    nudge != null
      ? {catalog: nudgeCatalogFor(nudge, draft), matched: true}
      : catalogForSearch(draft.intent!, searchTerms, draft.location, draft.zones);
  if (
    !showMore &&
    !searchMatched &&
    looksLikeQuestion(message) &&
    !isLocationChangeMessage(message) &&
    !mentionsTime(message)
  ) {
    return {text: FALLBACK_CAPABILITIES_MESSAGE, ui: {interactive: {type: 'none'}}};
  }
  const excluded = excludedVenueTitles(catalog, userMemory);
  const eligible = filterExcludedVenues(catalog, userMemory);
  const ranked = rankVenueOptions(
    eligible,
    dateIso,
    time,
    draft.dietaryNeeds ?? 'none',
    (venueId) =>
      memoryRankScore(venueId, userMemory) +
      friendRankScoreForCompanions(
        venueId,
        companionIds,
        message,
        draft.intent,
        communityLookup,
      ),
    {
      intent: draft.intent,
      spend:
        draft.spend === 'moderate' || draft.spend === 'upscale' || draft.spend === 'splurge' ? draft.spend : undefined,
      seen: draft.findHistory?.seen,
      opened: draft.findHistory?.opened,
      scores: options?.scores,
      meal: draft.meal,
      types: draft.types,
    },
  );
  const {options: pageOptions, hasMore, total} = paginateVenueOptions(ranked, page);
  const optionsOut = pageOptions.map((option) => {
    let row = option;
    const companionProof = memberSocialProofForVenue(
      row.id,
      row.title,
      communityMembers,
      companionIds,
    );
    if (companionProof != null) row = {...row, social_proof: companionProof};
    return row;
  });

  const title = buildVenueOptionsTitle(total, time);

  const exclusionNote =
    page === 0 && draft.personalizationNoteShown !== true
      ? buildVenueListPersonalizationNote(userMemory, excluded)
      : null;
  const mentionedFriend = mentionedCommunityMember(message, communityMembers);
  const location = draft.location ?? 'Amsterdam';
  const companionNames =
    draft.goingWithFriendIds
      ?.map((id) => communityLookup(id)?.name)
      .filter((name): name is string => name != null && name.length > 0) ?? [];
  const friendHint =
    companionNames.length > 0
      ? companionNames.length === 1
        ? `${companionNames[0]}'s picks first`
        : `${companionNames.slice(0, 2).join(' & ')}'s picks weighted`
      : mentionedFriend != null
        ? `${mentionedFriend.name}'s taste in the mix`
        : null;

  const matchedTerms = searchTerms.filter((term) =>
    catalog.some((venue) => venueMatchesTerms(venue, [term])),
  );
  const searchLabel = (searchMatched ? matchedTerms : searchTerms).join(' ');
  const lead =
    nudge != null
      ? `${nudge.lead} at ${time}.`
      : searchTerms.length > 0
      ? searchMatched
        ? `${capitalize(searchLabel)} picks at ${time}.`
        : `Nothing for "${searchLabel}" in the fallback data — here are other picks.`
      : options?.locationChanged === true
        ? `Top ${fallbackIntentLabel(draft.intent!)} picks in ${location}.`
        : openingLine(draft);

  const bullets: string[] = [lead.trim()];
  if (friendHint != null) bullets.push(friendHint);
  if (draft.partyDietarySummary != null && draft.partyDietarySummary.length > 0) {
    const shortDietary = draft.partyDietarySummary.split('—')[0]?.trim() ?? draft.partyDietarySummary;
    if (shortDietary.length > 0 && shortDietary.length < 80) bullets.push(shortDietary);
  }
  const factsLine =
    bullets.length <= 1
      ? `${bullets[0] ?? lead} Pick one below.`
      : `${bullets.map((line) => `- ${line}`).join('\n')}\n\nPick one below.`;

  const response = {
    text: page === 0 ? [exclusionNote, factsLine].filter(Boolean).join(' ') : '',
    ui: {
      interactive: {
        type: 'options',
        title,
        options: optionsOut,
        pagination: {page, has_more: hasMore, total},
      },
    },
  };
  const michelinApplied = applyMichelinModeToUi(response.text, response.ui, draft.intent);
  return {text: michelinApplied.text, ui: michelinApplied.ui as FallbackUi};
}

function buildClarifyResponse(draft: BookingDraft | undefined, message: string): {text: string; ui: FallbackUi} | null {
  if (!isVagueFreeText(message)) return null;

  if (draft?.intent == null) {
    return {
      text: 'Happy to help — what kind of table are you after?',
      ui: {
        interactive: {
          type: 'clarify',
          question: 'What kind of table?',
          options: [
            {id: 'casual', label: 'Something casual, nothing fussy.'},
            {id: 'date', label: "I'm looking for a date night table."},
            {id: 'group', label: 'I need a table for a group.'},
          ],
        },
      },
    };
  }

  if (draft.partySize == null) {
    return {
      text: 'How many are you?',
      ui: {
        interactive: {
          type: 'clarify',
          question: 'Party size',
          options: ['2', '3', '4', '5', '6+'].map((size) => ({
            id: `party-${size}`,
            label: size === '6+' ? 'Party of 6+' : `Party of ${size}`,
          })),
        },
      },
    };
  }

  if (draft.location == null) {
    return {
      text: 'Which area should I search?',
      ui: {
        interactive: {
          type: 'clarify',
          question: 'Location',
          options: [
            {id: 'loc-amsterdam', label: 'Amsterdam'},
            {id: 'loc-de-pijp', label: 'De Pijp'},
            {id: 'loc-jordaan', label: 'Jordaan'},
          ],
        },
      },
    };
  }

  if (draft.time == null) {
    return {
      text: 'Lunch, dinner or late?',
      ui: {
        interactive: {
          type: 'clarify',
          question: 'Lunch, dinner or late?',
          options: MEALS.map((meal) => ({id: `meal-${meal.id}`, label: meal.label})),
        },
      },
    };
  }

  return null;
}

function tryBroadCatalogOptions(
  draft: BookingDraft | undefined,
  message: string,
  userMemory: UserMemory,
  communityMembers: FriendFoodProfile[] = [],
): {text: string; ui: FallbackUi} | null {
  const companionIds = effectiveCommunityCompanionIds(draft?.goingWithFriendIds, communityMembers);
  const communityLookup = createCommunityFriendLookup(communityMembers);
  const intent = draft?.intent ?? 'Something casual, nothing fussy.';
  const catalog = getVenueOptionsForIntent(intent, draft?.location, draft?.zones);
  const eligible = filterExcludedVenues(catalog, userMemory);
  if (eligible.length < 3) return null;

  const time = draft?.time ?? '7:30pm';
  const dateIso = draft?.date;
  const ranked = rankVenueOptions(
    eligible,
    dateIso,
    time,
    draft?.dietaryNeeds ?? 'none',
    (venueId) =>
      memoryRankScore(venueId, userMemory) +
      friendRankScoreForCompanions(venueId, companionIds, message, intent, communityLookup),
  );
  const {options: pageOptions, hasMore, total} = paginateVenueOptions(ranked, 0);
  const optionsOut = pageOptions.map((option: VenueOptionCard) => {
    let row = option;
    const companionProof = memberSocialProofForVenue(
      row.id,
      row.title,
      communityMembers,
      companionIds,
    );
    if (companionProof != null) row = {...row, social_proof: companionProof};
    return row;
  });

  return {
    text: `A few popular picks around ${draft?.location ?? 'Amsterdam'}. Tap one to explore.`,
    ui: {
      interactive: {
        type: 'options',
        title: `Popular ${fallbackIntentLabel(intent)} spots`,
        options: optionsOut,
        pagination: {page: 0, has_more: hasMore, total},
      },
    },
  };
}

/** Saved casual places, a page at a time, ranked for the user and any friends
 * along. For when the agent is off and a message gives nothing to go on. */
export function casualPicksPage(
  page: number,
  draft: {
    goingWithFriendIds?: string[];
    zones?: string[];
    dietaryNeeds?: DietaryNeeds;
    date?: string;
    time?: string;
    location?: string;
  },
  userMemory: UserMemory,
  communityMembers: FriendFoodProfile[] = [],
): {options: VenueOptionCard[]; hasMore: boolean; total: number} {
  const companionIds = effectiveCommunityCompanionIds(draft.goingWithFriendIds, communityMembers);
  const communityLookup = createCommunityFriendLookup(communityMembers);
  const intent = 'Something casual, nothing fussy.';
  const ranked = rankVenueOptions(
    filterExcludedVenues(getVenueOptionsForIntent(intent, draft.location, draft.zones), userMemory),
    draft.date,
    draft.time ?? '7:30pm',
    draft.dietaryNeeds ?? 'none',
    (venueId) =>
      memoryRankScore(venueId, userMemory) +
      friendRankScoreForCompanions(venueId, companionIds, '', intent, communityLookup),
  );
  const {options, hasMore, total} = paginateVenueOptions(ranked, page);
  return {
    options: options.map((option) => {
      const proof = memberSocialProofForVenue(option.id, option.title, communityMembers, companionIds);
      return proof != null ? {...option, social_proof: proof} : option;
    }),
    hasMore,
    total,
  };
}

/** Results for a city the catalog doesn't cover: real places from OpenStreetMap. */
async function buildCityPicksResponse(
  draft: BookingDraft,
  message: string,
  tasteProfile: TasteProfile | null | undefined,
): Promise<{text: string; ui: FallbackUi}> {
  const location = draft.location!;
  const city = cityLabel(location);
  const showMore = /\bshow more\b/i.test(message);
  const page = showMore ? (draft.venueResultsPage ?? 1) : 0;
  const picks = await cityPicksPage(location, page, {
    cuisines: tasteProfile?.preferences.cuisineAffinities ?? [],
    diet: draft.dietaryNeeds ?? tasteProfile?.preferences.dietaryLean ?? 'none',
  });
  const michelin = draft.intent?.toLowerCase().includes('michelin') === true;
  const text =
    page > 0
      ? ''
      : picks.total === 0
        ? `I couldn't find places in ${city} without the agent. Try again in a moment, or pick Amsterdam.`
        : michelin
          ? `Michelin picks outside Amsterdam need the agent, which is off. Here are restaurants in ${city} instead.`
          : `Restaurants in ${city}, leaning on the cuisines you like. The agent's off, so these are from OpenStreetMap.`;
  return {
    text,
    ui: {
      interactive: {
        type: 'options',
        title: `Places in ${city}`,
        options: picks.options,
        pagination: {page, has_more: picks.hasMore, total: picks.total},
      },
    },
  };
}

export async function buildFallbackResponse(
  message: string,
  draft?: BookingDraft,
  tasteProfile?: TasteProfile | null,
  communityMembers: FriendFoodProfile[] = [],
) {
  const userMemory = getUserMemory(tasteProfile);
  const venue = draft?.venue;
  const time = draft?.time ?? 'the selected time';
  const wantsBooking = /\b(book|confirm|reserve|yes)\b/i.test(message);

  const parsedLocation = parseLocationFromMessage(message);
  const effectiveDraft =
    parsedLocation != null && draft != null
      ? {...draft, location: parsedLocation, venue: undefined, venueResultsPage: 0}
      : draft;

  // Booking happens in Google Maps from the detail card's Book button, so a
  // "book it" message lands on that card rather than a fake confirmation.
  const mentionsVenue = venue != null && message.toLowerCase().includes(venue.toLowerCase());
  if (venue != null && (mentionsVenue || wantsBooking)) {
    const known = findVenueOption(venue);
    return {
      text: wantsBooking
        ? 'Tap Book to finish in Google Maps. Your date, time and party size get copied.'
        : `${venue} fits the brief. Ready when you are.`,
      ui: {
        interactive: {
          type: 'detail',
          title: venue,
          detail: {
            subtitle: `${effectiveDraft?.location ?? 'Amsterdam'} · ${time}`,
            description:
              known?.description ??
              `A good match for ${effectiveDraft?.intent ?? 'this dinner'}${effectiveDraft?.partySize != null ? `, party of ${effectiveDraft.partySize}` : ''}.`,
            cta_label: `Book ${venue}`,
            menu_url: known?.menu_url,
            google_reviews_url: known?.google_reviews_url,
            tripadvisor_url: known?.tripadvisor_url,
          },
        },
      },
    };
  }

  if (isDraftReadyForVenues(effectiveDraft) && effectiveDraft!.dietaryNeeds == null) {
    const question =
      effectiveDraft!.partyDietarySummary != null
        ? `Any other dietary needs beyond your group? (${effectiveDraft!.partyDietarySummary})`
        : dietaryQuestionForMemory(userMemory);
    return {
      text: '',
      ui: {
        interactive: {
          type: 'dietary',
          question,
        },
      },
    };
  }

  if (isDraftReadyForVenues(effectiveDraft) && effectiveDraft!.dietaryNeeds != null) {
    if (!hasCatalogFor(effectiveDraft!.location)) {
      return buildCityPicksResponse(effectiveDraft!, message, tasteProfile);
    }
    return buildVenueOptionsFallbackResponse(
      effectiveDraft!,
      message,
      userMemory,
      communityMembers,
      {locationChanged: isLocationChangeMessage(message), scores: await reviewScores()},
    );
  }

  const clarify = buildClarifyResponse(effectiveDraft, message);
  if (clarify != null) return clarify;

  if (effectiveDraft != null && !hasCatalogFor(effectiveDraft.location)) {
    return buildCityPicksResponse(effectiveDraft, message, tasteProfile);
  }
  const broad = tryBroadCatalogOptions(effectiveDraft, message, userMemory, communityMembers);
  if (broad != null) return broad;

  return {
    text: FALLBACK_ASLEEP_MESSAGE,
    ui: {interactive: {type: 'none'}},
  };
}
