export const EXTENSION_NAME = 'nano_arena';
export const EXTENSION_DISPLAY_NAME = 'NanoGPT Curator & Arena';
export const EXTENSION_VERSION = '2.5.3';

export const NANOGPT_SUB_URL = 'https://nano-gpt.com/api/subscription/v1/models';
export const NANOGPT_DETAILED_URL = 'https://nano-gpt.com/api/v1/models?detailed=true';
export const NANOGPT_SUB_IMAGE_URL = 'https://nano-gpt.com/api/subscription/v1/image-models';
export const NANOGPT_IMAGE_MODELS_URL = 'https://nano-gpt.com/api/v1/images/models';
export const NANOGPT_DIRECT_IMAGES_URL = 'https://nano-gpt.com/api/v1/images';
export const NANOGPT_OPENAI_IMAGES_URL = 'https://nano-gpt.com/api/v1/images/generations';
export const NANOGPT_SUB_USAGE_URL = 'https://nano-gpt.com/api/subscription/v1/usage';
export const NANOGPT_SUB_USAGE_FALLBACK_URL = 'https://nano-gpt.com/api/management/v1/subscription/usage';
export const NANOGPT_CHECK_BALANCE_URL = 'https://nano-gpt.com/api/check-balance';

export const CATALOG_CACHE_KEY = 'sna_nanogpt_catalog_v1';
export const CATALOG_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
export const IMAGE_CATALOG_CACHE_KEY = 'sna_nanogpt_image_catalog_v1';
export const IMAGE_FILTER_HITS_KEY = 'sna_image_filter_hits_v1';
export const CARD_VISUAL_SHEETS_KEY = 'sna_card_visual_sheets_v1';
export const ARENA_RECOVERY_STORAGE_KEY = 'sna_arena_recovery_v1';
export const USAGE_API_KEY_STORAGE_KEY = 'sna_nanogpt_usage_key_v1';

export const MIN_ARENA_MODELS = 2;
export const MAX_ARENA_MODELS = 4;

export const DEFAULT_PRESETS = [
  {
    id: 'sub-trio',
    name: 'Sub Trio',
    models: [],
    slots: [],
  },
  {
    id: 'heavy-hitters',
    name: 'Heavy Hitters',
    models: [],
    slots: [],
  },
];

export const DEFAULT_REVISE_HELPER_MODEL_ID = 'z-ai/glm-5.3-flash-uncensored';

export const DEFAULT_IMAGE_SUB_PACK = Object.freeze([
  'z-image-turbo',
  'chroma',
  'hidream',
  'qwen-image',
]);

export const DEFAULT_IMAGE_STUDIO_SETTINGS = Object.freeze({
  mode: 'single', // 'single' | 'arena'
  activeModelId: 'z-image-turbo',
  arenaModelIds: ['z-image-turbo', 'chroma', 'hidream', 'qwen-image'],
  preferredOrientation: 'portrait', // 'portrait' | 'square' | 'landscape'
  selectedResolutions: {}, // { [modelId]: wireValue }
  stylePreset: 'match_card', // 'match_card' | 'anime' | 'semi_real' | 'photoreal' | 'cinematic' | 'dark_fantasy'
  useCardArtReference: true,
  autoAttachSingle: true,
});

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
  arenaSlots: [], // Array<{ id: string, modelId: string, presetName: string | null }>
  activePresetId: 'sub-trio',
  arenaPresets: DEFAULT_PRESETS,
  leaderboard: {}, // { [modelId]: { wins, appearances, blindWins, lastWinAt, lastWinningPreset } }
  comboLeaderboard: {}, // { [`${modelId}::${presetName}`]: { modelId, presetName, wins, appearances, blindWins, lastWinAt } }
  // v2.0.0 additions
  reviseModelMode: 'sub_helper', // 'active' | 'sub_helper'
  reviseHelperModelId: DEFAULT_REVISE_HELPER_MODEL_ID,
  showSteeringBar: true,
  directorNoteRole: 'system', // 'system' | 'user'
  directorNoteDepth: 0,
  expandPov: '1st', // '1st' | '2nd' | '3rd'
  expandModelMode: 'sub_helper', // 'active' | 'sub_helper'
  // v2.1.0 additions
  autoAdoptWinningPreset: true,
  // v2.2.0 additions
  samplerSpiceMode: 'off', // 'off' | 'subtle' | 'wildcard'
  autoHealPresetAutoGuard: true,
  presetAutoGuardGitHealed: false,
  presetAutoGuardPendingInstall: false,
  // v2.4.0 additions
  showUsagePill: true,
  // v2.5.0 additions
  showSilentSendPill: false,
  showImagePill: true,
  imageStudio: {
    mode: 'single',
    activeModelId: 'z-image-turbo',
    arenaModelIds: ['z-image-turbo', 'chroma', 'hidream', 'qwen-image'],
    preferredOrientation: 'portrait',
    selectedResolutions: {},
    stylePreset: 'match_card',
    useCardArtReference: true,
    autoAttachSingle: true,
  },
});

export const CANDIDATE_LETTERS = ['A', 'B', 'C', 'D'];
