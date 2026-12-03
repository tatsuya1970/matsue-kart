// vite.config.ts の define で埋め込むビルドの識別 (コミットとビルド時刻)
declare const __BUILD__: { commit: string; time: string };

// ビルド時に渡す設定 (src/telemetry.ts)
interface ImportMetaEnv {
  readonly VITE_TELEMETRY_URL?: string;
  /** ランキングの受け口 (workers/turn/ の /ranking)。未設定ならランキングを出さない (src/ranking.ts) */
  readonly VITE_RANKING_URL?: string;
  /** AdSense の広告ユニットの ID (トップ画面 / ランキング)。未設定なら広告を出さない (src/ads.ts) */
  readonly VITE_ADSENSE_SLOT_TOP?: string;
  readonly VITE_ADSENSE_SLOT_RANK?: string;
}
