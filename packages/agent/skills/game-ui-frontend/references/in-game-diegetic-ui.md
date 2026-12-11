---
name: in-game-diegetic-ui
description: Dual-Track In-Game Diegetic UI recipes, 9-slice card frame & painted skill badge pipeline, and SaaS Card Slop veto checklist.
triggers: [card, cards, upgrade, shop, reward, relic, blessing, badge, icon, dialog, plaque, saas, nine-slice, 9-slice, 卡牌, 强化, 商店, 徽章, 图标, 结算]
---

# In-Game Diegetic UI & Anti-SaaS Card Craft Guide

## 1. Material Recipes by World Genre (Never Dark Web Glass)
Match card/panel physical materials directly to the game world:
- **Sci-Fi / Mecha / Star-Gate**: Chamfered gunmetal/titanium plates, riveted corner brackets, recessed energy conduits, luminous faction trim, subtle brushed-metal grain.
- **Fantasy / Roguelike / Dungeon**: Beveled carved slate or parchment scrolls, hammered bronze/gold corner clasps, rarity-tinted wax seals or rune inlays.
- **Cozy / Ceramic / Craft**: Warm glazed stoneware or hand-stitched linen cards, embossed wood frames, painted botanical/craft badges.
- **Pixel Arcade**: Crisp 2–3 tone pixel bevel borders (`image-rendering: pixelated`), dithered inner wells, hand-pixelled 32×32/48×48 skill sprites.

## 2. Asset Pipeline for Choice / Upgrade / Shop Cards
1. **Generate the 9-Slice Card Frame**: Call `pressmake_asset` (`action: "generate_ui_skin"`, specifying `theme`, `palette`, `motif`) to produce `assets/ui/skin-frame.png`, `assets/ui/skin-emblem.png`, and `assets/ui/ui-skin.descriptor.json`. Keep center quiet for live localized text; put ornament in the four corners.
2. **Generate Painted Full-Color Skill / Item Badges**: Call `pressmake_asset` (`action: "generate_image"`, `waitSeconds: 0`) per distinct skill/relic icon on a flat `#FF00FF` or `#00FF00` key backdrop (rich painted shading, crisp silhouette, zero text/letters), then run `pressmake_asset` (`action: "process_image"`, `op: "bg_remove"`, `despill: true`, `removeInteriorHoles: true`) + `op: "trim"`. Register under `assets/ui/` in `src/assets.manifest.json`.
3. **Mount with `@pressmake/game-sdk`**: Use `mountDiegeticCardSurface` or `mountNineSliceSkinLayer` (`border-image` decorative layer) + `<img src="./assets/ui/badge-*.png">` inside `[data-pm-card]` hosts (or `createCanvasNineSliceCache` / Phaser `add.nineslice` + sprite badges in Canvas/Phaser).

## 3. SaaS Card Slop Veto Checklist (`IN_GAME_SAAS_CARD_SLOP`)
Reject and redo immediately if ANY in-game choice, upgrade, shop, reward, chapter, or settlement surface shows:
- Dark navy/charcoal translucent rounded rectangle (`border-radius: 12–20px` + `1px solid rgba(255,255,255,0.1x)`) with no `border-image` / `background-image: url(...)` / procedural texture frame;
- Top-left `32–44px` gray translucent square holding a monochrome stroke-only wireframe `<svg>` (Lucide-style clock/star/arrow) paired with white title + muted gray one-line subtitle.
