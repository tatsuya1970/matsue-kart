// Google AdSense の広告 — トップ画面 (タイトルとリザルト) とランキングにだけ出す
//
// 広告の枠は #overlay の中にだけ置くので、レース中は画面ごと隠れて出ない。自動広告 (画面の下に
// 張り付く広告や全画面の広告) はレースの画面やタッチ操作のボタンに被るので使わない
// (AdSense の管理画面でも、このサイトの自動広告は切っておく)。
//
// パブリッシャー ID は index.html の <meta name="google-adsense-account"> から読む (サイトの審査にも使う)。
// 広告ユニットの ID はビルド時の VITE_ADSENSE_SLOT_TOP / VITE_ADSENSE_SLOT_RANK
// (GitHub Actions ではリポジトリ変数 ADSENSE_SLOT_TOP / ADSENSE_SLOT_RANK)。RANK を省くと TOP と同じ
// ユニットを使い、どちらも無ければ広告は出さない (開発サーバーでは設定しないので出ない)。
// 撮影・デバッグ用の URL (?debug=1 など) と ?noads=1 でも出さない (呼ぶ側が eligibleRun で決める)。
//
// 枠 (<div class="ad" data-ad="top|rank">) が見えたときに <ins class="adsbygoogle"> を作って読み込みを頼む。
// 隠れている (display:none の中の) 枠に頼むと幅 0 で失敗するため、画面を切り替えるたびに showAds() を呼ぶ。
// 1 つの枠には 1 ページで 1 回だけ頼む (AdSense は、操作によらない広告の差し替えを認めていない)。

declare global {
  interface Window { adsbygoogle?: unknown[] }
}

const SLOT_TOP: string = import.meta.env.VITE_ADSENSE_SLOT_TOP ?? '';
const SLOTS: Record<string, string> = {
  top: SLOT_TOP,
  rank: import.meta.env.VITE_ADSENSE_SLOT_RANK || SLOT_TOP,
};

let client = '';
let ready = false;

/** パブリッシャー ID とユニット ID がそろっているか */
export function adsConfigured(pub: string, slots: Record<string, string>): boolean {
  return /^ca-pub-\d+$/.test(pub) && Object.values(slots).some(s => /^\d+$/.test(s));
}

/**
 * 広告のスクリプトを読み込み、見えている枠を埋める。ゲームの読み込みが終わってから呼ぶ
 * (3D データの読み込みと回線を取り合わないように)。
 * @param allowed 普通に遊んでいる URL か (撮影・デバッグ用の URL では出さない)
 */
export function setupAds(allowed: boolean): void {
  client = document.querySelector<HTMLMetaElement>('meta[name="google-adsense-account"]')?.content ?? '';
  if (!allowed || new URLSearchParams(location.search).has('noads') || !adsConfigured(client, SLOTS)) return;
  const s = document.createElement('script');
  s.async = true;
  s.crossOrigin = 'anonymous';
  s.src = `https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${client}`;
  s.onload = () => { ready = true; showAds(); };
  // 広告ブロッカーなどで読めなくてもゲームには関わらないので、何もしない (onerror は付けない)
  document.head.append(s);
}

/** 見えている広告の枠を埋める。ランキングを開いたとき・リザルトを出したときに呼ぶ */
export function showAds(): void {
  if (!ready) return;   // スクリプトが届いたら setupAds から呼ばれる
  for (const box of Array.from(document.querySelectorAll<HTMLElement>('.ad[data-ad]'))) {
    const slot = SLOTS[box.dataset.ad!];
    if (!slot || box.dataset.requested) continue;
    if (box.offsetWidth === 0) continue;   // まだ隠れている。見えたときにもう一度呼ばれる
    box.dataset.requested = '1';
    const ins = document.createElement('ins');
    ins.className = 'adsbygoogle';
    ins.style.display = 'block';
    ins.dataset.adClient = client;
    ins.dataset.adSlot = slot;
    ins.dataset.adFormat = 'auto';
    // ランキングの枠 (幅 420px) やスマホの画面からはみ出さないよう、枠の幅に収める
    ins.dataset.fullWidthResponsive = 'false';
    box.append(ins);
    try {
      (window.adsbygoogle ||= []).push({});
    } catch (e) {
      console.warn('AdSense:', e);
    }
  }
}
