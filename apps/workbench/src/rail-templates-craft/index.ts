export {
  clearElementChildren,
  createBlankStartCard,
  createSelectedCheckBadge,
  createSvgIcon,
  type BlankStartCardOptions,
} from "./arcade-cards.js";

export {
  KNOWN_TEMPLATE_COVER_FILES,
  KNOWN_TEMPLATE_COVER_IMAGES,
  engineShortDimensionLabel,
  resolveProjectCoverUrl,
  resolveTemplateCoverImage,
  type ProjectCoverCandidate,
} from "./template-covers.js";

export {
  buildRailMonogramTile,
  computeHoverCardPosition,
  createRailHoverCardController,
  formatRailEngineBadge,
  formatRailMonogram,
  formatRailUpdatedTime,
  hashRailSeed,
  resolveTitaniumTone,
  type RailHoverCardController,
  type RailHoverCardOptions,
  type RailHoverCardProject,
  type RectLike,
  type SizeLike,
  type TitaniumTone,
} from "./rail-hover-card.js";
