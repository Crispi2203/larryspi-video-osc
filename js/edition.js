// Edició de l'app: «recorder» (LarrysPiVideoOSC, grava) o «player» (LarrysPiVideoOSC Player: obre les preses
// gravades amb l'altra per revisar-les, anotar-les, corregir-les, fer-ne el render i desar-les; sense càmera, àudio ni OSC).
// El Player el genera tools/build-player.mjs a partir d'aquesta mateixa app: posa <html data-edition="player">.
export const EDITION = (typeof document !== 'undefined' && document.documentElement && document.documentElement.dataset.edition) || 'recorder';
export const IS_PLAYER = EDITION === 'player';
/** Pestanyes del Player (la primera és la d'inici) */
export const PLAYER_TABS = ['revision', 'marcas', 'render', 'desar'];
