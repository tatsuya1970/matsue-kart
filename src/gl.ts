// WebGL を作れないとき・失ったときの見立て (Issue #3、呉の Issue #4 (kure-kart))。DOM に触るのは呼ばれたときだけ (試験から読み込めるように)

/** 端末のメモリ (GB)。Chrome 系だけが出す。原因の手がかりとして記録に添える */
export function deviceMemory(): number | undefined {
  const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  return typeof mem === 'number' ? mem : undefined;
}

/**
 * GPU の名前 (喪失の記録に添える)。失った後は読めないので、作った直後に読んでおく。
 * Safari は機種によらず「Apple GPU」としか出さない。読めなければ空
 */
export function gpuName(gl: WebGLRenderingContext | WebGL2RenderingContext): string {
  try {
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    return String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? '').slice(0, 100);
  } catch {
    return '';
  }
}

/** 失ったあと、ブラウザが戻すのをこの時間だけ待つ。過ぎたら戻らなかったものとして記録を送る */
export const GL_RESTORE_WAIT_MS = 10000;

export interface GlLossHandlers {
  /** 失った時点の様子 (記録に添える)。戻ると three.js の数え方 (renderer.info) が 0 からになるので、失った時点で取る */
  snapshot: () => Record<string, unknown>;
  /**
   * 記録を送る。1 回の喪失につき 1 回だけ呼ぶ。待つ間に戻った: recovered (通知しない)。
   * 待っても戻らない・待つ間にページを閉じた (読み込み直した): contextlost (通知する)。
   * data の ms は、戻るまで・あきらめるまでのミリ秒
   */
  report: (event: 'contextlost' | 'recovered', data: Record<string, unknown>) => void;
  /** 失ったとき (案内を出す) */
  onLost: () => void;
  /** 戻ったとき (案内を消す)。待つ時間を過ぎてから戻ったときも呼ぶ */
  onRestored: () => void;
  now?: () => number;
}

/**
 * WebGL のコンテキストの喪失と復帰を見張る。canvas はゲームの canvas、page は window (pagehide を聞く)。
 * 失っても preventDefault しておけば、ブラウザが戻せたときに webglcontextrestored が来る
 * (GPU のプロセスが落ちて立ち上がり直したとき・GPU を切り替えたときなど)。three.js はそれを受けて
 * 作り直し、次の描画でテクスチャやジオメトリを手元の画像と配列から上げ直すので、読み込み直さずに続けられる。
 * 戻ったかどうかは少し待たないと分からないので、記録は戻ったとき・待つ時間を過ぎたとき・ページを閉じるときに送る。
 * 返り値の lost() は、今失っているか
 */
export function watchGlLoss(canvas: EventTarget, page: EventTarget, h: GlLossHandlers): { lost: () => boolean } {
  const now = h.now ?? (() => performance.now());
  let lost = false;
  let pending: { at: number; data: Record<string, unknown>; timer: ReturnType<typeof setTimeout> } | null = null;
  const flush = (event: 'contextlost' | 'recovered') => {
    if (!pending) return;
    clearTimeout(pending.timer);
    const { at, data } = pending;
    pending = null;
    h.report(event, { ...data, ms: Math.round(now() - at) });
  };
  canvas.addEventListener('webglcontextlost', e => {
    e.preventDefault();   // 戻せる可能性を残す (これが無いと restored が来ない)
    lost = true;
    if (!pending) pending = { at: now(), data: h.snapshot(), timer: setTimeout(() => flush('contextlost'), GL_RESTORE_WAIT_MS) };
    h.onLost();
  });
  canvas.addEventListener('webglcontextrestored', () => {
    lost = false;
    flush('recovered');
    h.onRestored();
  });
  page.addEventListener('pagehide', () => flush('contextlost'));
  return { lost: () => lost };
}

/**
 * WebGL1 なら作れるか。three.js は WebGL2 しか使わないので、WebGL2 を作れなかったときに
 * 「端末かブラウザが WebGL2 だけを止めている」のか「WebGL 自体が使えない」のかを見分ける。
 * ゲームの canvas に触らないよう別の canvas で試し、作れたらすぐ手放す
 */
export function canCreateWebGL1(): boolean {
  try {
    const gl = document.createElement('canvas').getContext('webgl');
    if (!gl) return false;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return true;
  } catch {
    return false;
  }
}

export interface GlEnv {
  /** WebGL2RenderingContext があるか (無ければブラウザが古い) */
  webgl2Api: boolean;
  /** タッチが主の端末か (スマホ・タブレット) */
  mobile: boolean;
  /** アプリ内ブラウザか (src/net.ts の inAppBrowser) */
  inApp: boolean;
}

/**
 * WebGL を作れなかったときの直し方 (i18n のキー)。試してほしい順に並べる。
 * 読み込み直すだけでは直らないことが多い: スマホはメモリ不足か、GPU の不調でブラウザが
 * このサイトの WebGL を止めている (ブラウザを開き直すまで続く)。PC はハードウェア
 * アクセラレーションが切れているか、ドライバが古くてブラウザが GPU を使わない
 */
export function glUnavailableTips(env: GlEnv): string[] {
  if (!env.webgl2Api) return ['gl.tip.oldBrowser'];
  if (env.mobile) return ['gl.tip.closeApps', 'gl.tip.restartMobile', env.inApp ? 'gl.tip.openInBrowser' : 'gl.tip.update'];
  return ['gl.tip.hwAccel', 'gl.tip.driver', 'gl.tip.otherBrowser'];
}
