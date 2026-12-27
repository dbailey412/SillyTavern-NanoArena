export const EXTENSION_NAME = 'nano_arena';
export const EXTENSION_DISPLAY_NAME = 'NanoGPT Curator & Arena';

export const NANOGPT_SUB_URL = 'https://nano-gpt.com/api/subscription/v1/models';
export const NANOGPT_DETAILED_URL = 'https://nano-gpt.com/api/v1/models?detailed=true';

export const CATALOG_CACHE_KEY = 'sna_nanogpt_catalog_v1';
export const CATALOG_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

export const MIN_ARENA_MODELS = 2;
export const MAX_ARENA_MODELS = 4;

export const DEFAULT_PRESETS = [
  {
    id: 'sub-trio',
    name: 'Sub Trio',
    models: [],
  },
  {
    id: 'heavy-hitters',
    name: 'Heavy Hitters',
    models: [],
  },
];

export const DEFAULT_SETTINGS = Object.freeze({
  activeTierFilter: 'all', // 'all' | 'sub' | 'payg' | 'favorites'
  favorites: [],
  hiddenModels: [],
  smartFilters: {
    hideDatedDuplicates: true,
    hideNonRpUtility: true,
    autoPaygOverride: true,
  },
  showSendBarButton: true,
  armedArenaMode: false,
  blindMode: false,
  mobileArenaLayout: 'tabs', // 'tabs' | 'stack'
  arenaModels: [],
  activePresetId: 'sub-trio',
  arenaPresets: DEFAULT_PRESETS,
  leaderboard: {}, // { [modelId]: { wins: number, appearances: number, blindWins: number, lastWinAt: number } }
});

export const CANDIDATE_LETTERS = ['A', 'B', 'C', 'D'];
