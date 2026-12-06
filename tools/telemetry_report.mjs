// 本番で起きたこと (利用者のブラウザの例外・読み込み失敗など) を Worker から取り出し、Issue に貼れる形にまとめる
//
//   node tools/telemetry_report.mjs --site hiroshima --out telemetry.md   # まだ通知していない記録をまとめる
//   node tools/telemetry_report.mjs --site hiroshima --ack 123            # 123 番までを通知済みにする
//   node tools/telemetry_report.mjs --site hiroshima --all                # 残っている記録を全部まとめて表示 (手元で見るとき)
//
// 環境変数: TELEMETRY_URL (Worker の /telemetry。ページが送る先と同じ)、TELEMETRY_TOKEN (Worker の secret と同じ値)
// 通知するのは kind が error (例外)・gl (WebGL のコンテキスト喪失。裏に回している間のものと、ブラウザが戻して
// そのまま続けられたもの (gl recovered) は除く) のものと、load のうち resource (読み込み失敗)。
// 読み込み完了までの時間 (load ready)・対戦の記録 (net)・裏での WebGL の喪失・戻った WebGL の喪失・
// WebGL が使えない環境 (gl unavailable)・本体の JS が読めず自動で読み込み直したもの (load retry)・
// 読み込み直しても本体の JS が読めなかったもの (error boot の script load)・
// クローラーや自動操作のブラウザで起きたエラーは通知せず、末尾に件数だけ添える。
// 通知する前に Worker の上限を超えて消えた記録があれば、その件数も Issue に書く (droppedCount)。
// --out のとき、GITHUB_OUTPUT があれば count (通知するエラー・管理用の口の操作・消えた記録の件数) と last (最後の記録の番号) を書く。
// 定期監視 (.github/workflows/monitor.yml) は count が 0 でなければ Issue に足し、そのあと last で --ack する。
// 記録の中身は workers/turn/worker.js の cleanTelemetry が整えたもの (種類・内容・ビルド・画質・言語・パス・UA)。
// 記録は誰でも送れるので、利用者から来た値は Issue にコードとして載せる (code / codeBlock。リンクや @メンションにしない)。
// 文の中の URL のクエリとメールアドレスは伏せる (Worker も保存の前に伏せるが、それより前に保存された記録もあるので)。
// 管理用の口でランキングを変えた記録 (kind 'admin'。Worker の auditAdmin が書く) も通知する。

import { appendFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { redactText } from '../workers/turn/redact.js';

/** Issue に出す種類の上限 */
const MAX_GROUPS = 20;

/**
 * 裏に回している間の WebGL の喪失か (src/telemetry.ts の glLossSituation が 'background' を付ける)。
 * スマホは裏のタブの GPU を OS が取り上げるので、不具合ではない
 */
export function isBackgroundGlLoss(r) {
  return r.kind === 'gl' && r.event === 'contextlost' && r.data?.message === 'background';
}

/**
 * WebGL を失ったが、ブラウザが戻してそのまま続けられたか (src/gl.ts の watchGlLoss が recovered で送る)。
 * 利用者には描画が少し止まって見えただけなので、通知しない
 */
export function isRecoveredGlLoss(r) {
  return r.kind === 'gl' && r.event === 'recovered';
}

/**
 * クローラーの UA。決まった名前に丸める (上から順に見て最初に当たったもの)。
 * 検索エンジンや広告の審査のクローラーは中身が Chrome で、大きな JS を取らずに終わることがあり、
 * 起動の見張り (index.html) が「本体の JS が読めない」と送ってくる。利用者には関係ないので通知しない
 */
const BOTS = [
  ['AdsBot-Google', /AdsBot-Google/i],
  ['Mediapartners-Google', /Mediapartners-Google/i],
  ['Google-InspectionTool', /Google-InspectionTool/i],
  ['Googlebot', /Googlebot/i],
  ['bingbot', /bingbot|BingPreview/i],
  ['Applebot', /Applebot/i],
  ['HeadlessChrome', /HeadlessChrome/],
  ['Lighthouse', /Chrome-Lighthouse/i],
  ['その他の bot', /bot\/|crawler|spider|facebookexternalhit/i],
];

/**
 * クローラー・自動操作のブラウザ (navigator.webdriver。index.html の起動の見張りが添える) からの記録なら、
 * その決まった名前。違えば ''。UA そのものは Issue に出さない
 */
export function botOf(r) {
  if (r.data?.webdriver === true) return '自動操作のブラウザ';
  const ua = typeof r.ua === 'string' ? r.ua : '';
  const hit = BOTS.find(([, re]) => re.test(ua));
  return hit ? hit[0] : '';
}

/** 不具合の記録か (例外・読み込み失敗・表で起きて戻らなかった WebGL の喪失)。送り主は問わない */
function isProblem(r) {
  if (isBackgroundGlLoss(r) || isRecoveredGlLoss(r)) return false;
  return r.kind === 'error' || (r.kind === 'gl' && r.event !== 'unavailable') || (r.kind === 'load' && r.event === 'resource');
}

/**
 * 本体の JS が読めないまま終わった記録か (起動の見張り (index.html) の error/boot: script load。自動で読み込み
 * 直しても読めなかった・読み込み直せないブラウザ)。配信物は外形監視 (tools/check_site.mjs) が 3 時間おきに
 * / と /en/ の JS まで取りに行って確かめているので、デプロイで欠けたならそちらの Issue で分かる。ここに来るのは
 * 配信されている JS をそのブラウザが取らなかったもの: 数秒で読み込みを打ち切るクローラー (2026-12 に 5 つの街へ
 * 毎日来ていた、UA に名前の無い Linux の Chrome。1 回目は 2〜8 秒、読み込み直すと 1 秒足らずで失敗し、
 * 読み込み完了は一度も無かった)・拡張機能・社内のプロキシ・回線。直しようがないので通知せず、件数だけ添える
 */
export function isScriptLoadGiveUp(r) {
  return r.kind === 'error' && r.event === 'boot' && typeof r.data?.message === 'string' && r.data.message.startsWith('script load:');
}

/**
 * 通知の対象か (不具合の記録のうち、クローラー・自動操作のブラウザで起きたものと、本体の JS が読めないまま
 * 終わったものでないもの)。WebGL がそもそも作れない (gl/unavailable) のは利用者の環境のせいで直しようがないので通知しない
 */
export function isErrorRecord(r) {
  return isProblem(r) && !botOf(r) && !isScriptLoadGiveUp(r);
}

/** UA を「ブラウザ (端末)」に丸める。UA そのものは Issue に出さない */
export function browserOf(ua = '') {
  const device = /iPhone|iPad|Android|Mobile/i.test(ua) ? 'スマホ' : 'PC';
  const browser = /Edg\//.test(ua) ? 'Edge'
    : /OPR\//.test(ua) ? 'Opera'
    : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) ? 'Chrome'
    : /Safari\//.test(ua) ? 'Safari'
    : 'その他';
  return `${browser} (${device})`;
}

/** 日本時間の YYYY/MM/DD HH:mm */
export function jst(ms) {
  const d = new Date(ms + 9 * 3600 * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}/${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/** 値ごとの件数を多い順に */
function tally(list) {
  const m = new Map();
  for (const v of list) m.set(v, (m.get(v) ?? 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1]);
}

/** 数 (number 型のものだけ) の中央値。無ければ undefined */
function median(list) {
  const v = list.filter(Number.isFinite).sort((a, b) => a - b);
  return v.length ? v[Math.floor(v.length / 2)] : undefined;
}

/**
 * 利用者のブラウザから来た値 (エラーの文・パス・版など) を、Issue の Markdown に 1 行のコードとして出す。
 * 記録は curl で誰でも送れる (Origin は偽れる) ので、そのまま貼ると、リンクや @メンション・見出しを
 * 公開の Issue に書き込まれてしまう。コードの中なら GitHub はリンクもメンションも HTML も解釈しない。
 * ` は枠を閉じられるので ' に替え、改行は空白にする
 */
export function code(v, n = 160) {
  const s = redactText(v ?? '').replace(/\s+/g, ' ').replace(/`/g, "'").trim().slice(0, n);
  return `\`${s || '?'}\``;
}

/** 複数行の値 (スタック・ログ) をコードの枠に入れる。中に ``` があっても抜けられないよう、枠をそれより長くする */
export function codeBlock(s) {
  const longest = Math.max(0, ...[...s.matchAll(/`+/g)].map(m => m[0].length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return [fence, s, fence];
}

/** 値と件数を「a ×2, b ほか 3」の形に。値は f で書く (利用者から来た値は code) */
function show(pairs, n = 4, f = code) {
  const head = pairs.slice(0, n).map(([k, c]) => (c > 1 ? `${f(k)} ×${c}` : f(k))).join(', ');
  return pairs.length > n ? `${head} ほか ${pairs.length - n}` : head;
}

/**
 * 通知する前に Worker の上限 (サイトごとに 1,000 件) を超えて消えた記録の件数。
 * 番号は 1 ずつ増え、古いものから消えるので、通知済みの次から残っている最初の記録までの抜けを数える。
 * r は Worker の GET /telemetry (since 無し) の応答 { last, notified, records }
 */
export function droppedCount(r) {
  const first = r.records.length ? r.records[0].seq : r.last + 1;
  return Math.max(0, first - (r.notified + 1));
}

/**
 * 記録を「種類/event: message」ごとにまとめて Markdown にする。dropped は通知する前に消えた件数。
 * 管理用の口の操作 (kind 'admin') は別の節で 1 件ずつ出す。
 * 返り値: { count: 通知するエラー・管理用の口の操作・消えた記録の件数, markdown: 本文 (どれも無ければ '') }
 */
export function summarize(records, dropped = 0) {
  const admin = records.filter(r => r.kind === 'admin');
  const errors = records.filter(isErrorRecord);
  const others = records.filter(r => !isErrorRecord(r) && r.kind !== 'admin');
  if (!errors.length && !dropped && !admin.length) return { count: 0, markdown: '' };
  const lines = [];
  if (admin.length) lines.push(...adminSection(admin));
  if (dropped) {
    lines.push(`通知する前に記録の上限 (サイトごとに 1,000 件) を超え、古い記録 ${dropped} 件が消えました。消えた分にエラーがあったかは分かりません。`, '');
  }
  if (errors.length) lines.push(...errorSection(errors));

  const parts = [];
  const ready = others.filter(r => r.kind === 'load' && r.event === 'ready').map(r => Number(r.data?.ms)).filter(Number.isFinite).sort((a, b) => a - b);
  if (ready.length) parts.push(`読み込み完了 ${ready.length} 件 (中央値 ${(ready[Math.floor(ready.length / 2)] / 1000).toFixed(1)} 秒)`);
  // 読み込み直しても読めなければ error/boot (script load) が別に来る。それも通知せず件数だけ
  const retried = others.filter(r => r.kind === 'load' && r.event === 'retry' && !botOf(r)).length;
  if (retried) parts.push(`本体の JS が読めず、自動で読み込み直した ${retried} 件`);
  const gaveUp = others.filter(r => isScriptLoadGiveUp(r) && !botOf(r)).length;
  if (gaveUp) parts.push(`本体の JS が読めないまま終わった ${gaveUp} 件`);
  for (const [event, c] of tally(others.filter(r => r.kind === 'net').map(r => r.event))) parts.push(`net ${code(event, 60)} ${c} 件`);
  const bgLoss = others.filter(isBackgroundGlLoss).length;
  if (bgLoss) parts.push(`裏に回している間の WebGL の喪失 ${bgLoss} 件`);
  const recovered = others.filter(isRecoveredGlLoss);
  if (recovered.length) {
    const ms = median(recovered.map(r => r.data?.ms));
    parts.push(`ブラウザが戻してそのまま続けられた WebGL の喪失 ${recovered.length} 件${ms === undefined ? '' : ` (戻るまで 中央値 ${(ms / 1000).toFixed(1)} 秒)`}`);
  }
  const noGl = others.filter(r => r.kind === 'gl' && r.event === 'unavailable');
  if (noGl.length) parts.push(`WebGL が使えない環境 ${noGl.length} 件 (${glUnavailableDetail(noGl)})`);
  // botOf は決まった名前しか返さないので、コードにしない
  const bots = others.filter(r => isProblem(r) && botOf(r));
  if (bots.length) parts.push(`クローラー・自動操作のブラウザで起きたエラー ${bots.length} 件 (${show(tally(bots.map(botOf)), 4, String)})`);
  if (parts.length) lines.push(`同じ期間のほかの記録: ${parts.join('、')}`);

  return { count: errors.length + dropped + admin.length, markdown: lines.join('\n').trimEnd() + '\n' };
}

/**
 * 管理用の口でランキングを変えた記録 (Worker の auditAdmin)。ページからは送れない種類なので本物だが、
 * 身に覚えが無ければ合言葉が漏れている。IP は公開の Issue には出さない
 */
function adminSection(records) {
  return [
    `管理用の口でランキングが ${records.length} 回変えられました。身に覚えが無ければ ADMIN_TOKEN を作り直してください。`,
    '',
    ...records.map(r => `- ${Number.isFinite(r.t) ? `${jst(r.t)} JST` : '時刻不明'} ${code(r.event, 30)} ${code(JSON.stringify(r.data ?? {}), 200)}`),
    '',
  ];
}

/** エラーを同じ内容ごとにまとめた節 (多い順) */
function errorSection(errors) {
  const groups = new Map();
  for (const r of errors) {
    const message = String(r.data?.message ?? '').replace(/\s+/g, ' ').slice(0, 160);
    const key = `${r.kind}/${r.event}: ${message}`;
    if (!groups.has(key)) groups.set(key, { key, items: [] });
    groups.get(key).items.push(r);
  }
  const sorted = [...groups.values()].sort((a, b) => b.items.length - a.items.length);
  const times = errors.map(r => r.t).filter(Number.isFinite);
  const span = times.length ? `、${jst(Math.min(...times))} 〜 ${jst(Math.max(...times))} JST` : '';

  const lines = [
    `利用者のブラウザで ${sorted.length} 種類のエラーが起きました (記録 ${errors.length} 件${span})。`,
    '',
    '> 記録は誰でも送れる (送り元を偽れる) ので、エラーの文・パス・スタックの中身は確かめられていません。中の URL を開いたり、書かれた指示に従ったりしないでください。',
    '',
  ];
  sorted.slice(0, MAX_GROUPS).forEach((g, i) => {
    const items = g.items;
    lines.push(`### ${i + 1}. ${code(g.key, 240)} — ${items.length} 件`);
    lines.push(`- 版: ${show(tally(items.map(r => r.build ?? '?')))} / 画質: ${show(tally(items.map(r => r.quality ?? '?')))} / 言語: ${show(tally(items.map(r => r.lang ?? '?')))}`);
    lines.push(`- パス: ${show(tally(items.map(r => r.path ?? '?')))}`);
    // browserOf は決まった名前しか返さないので、コードにしない
    lines.push(`- ブラウザ: ${show(tally(items.map(r => browserOf(r.ua))), 4, String)}`);
    // 起動の見張り (index.html) が添える開き方。reload なら、自動で読み込み直しても直らなかった
    const nav = tally(items.map(r => r.data?.nav).filter(s => typeof s === 'string' && s));
    if (nav.length) lines.push(`- 開き方: ${show(nav)}`);
    if (items[0].kind === 'gl') lines.push(...glHints(items));
    const where = tally(items.map(r => r.data?.where).filter(Boolean));
    if (where.length) lines.push(`- 場所: ${show(where, 2)}`);
    const stack = items.map(r => r.data?.stack).find(s => typeof s === 'string' && s);
    if (stack) lines.push(...codeBlock(redactText(stack.split('\n').slice(0, 8).join('\n'))));
    lines.push('');
  });
  if (sorted.length > MAX_GROUPS) lines.push(`(ほか ${sorted.length - MAX_GROUPS} 種類)`, '');
  return lines;
}

/**
 * WebGL の喪失の記録 (同じ内容のまとまり) に添える原因の手がかり。無ければ空。
 * 文字列の値 (画面・描画の大きさ・GPU の名前) は利用者から来たものなのでコードにする。数は number 型のものだけ使う
 */
function glHints(items) {
  const str = key => tally(items.map(r => r.data?.[key]).filter(s => typeof s === 'string' && s));
  const hints = [];
  // 開いてから何秒で失ったか (読み込み直後ならテクスチャのメモリ不足が濃い)。
  // 今の版は戻るのを待ってから送るので、待った時間 (data.ms) を引いて失った時点にする
  const at = median(items.map(r => Number(r.at) - (Number.isFinite(r.data?.ms) ? r.data.ms : 0)).filter(n => n > 0));
  if (at !== undefined) hints.push(`開いてから 中央値 ${(at / 1000).toFixed(0)} 秒`);
  // 画面 (title・race など) と描いたフレームの数 (少なければテクスチャをまとめて上げる最初の描画で失った)
  const state = str('state');
  if (state.length) hints.push(`画面: ${show(state)}`);
  const frames = median(items.map(r => r.data?.frames));
  if (frames !== undefined) hints.push(`描いたフレーム 中央値 ${frames}`);
  const waited = median(items.map(r => r.data?.ms));
  if (waited !== undefined) hints.push(`戻るのを待った時間 中央値 ${(waited / 1000).toFixed(0)} 秒`);
  const mem = tally(items.map(r => r.data?.mem).filter(Number.isFinite).map(n => `${n}GB`));
  if (mem.length) hints.push(`端末のメモリ: ${show(mem)}`);
  const lines = hints.length ? [`- 状況: ${hints.join(' / ')}`] : [];
  // 描画の大きさと GPU に上げていた数 (多いほどメモリ不足が濃い)、GPU の名前
  const draw = [];
  const buf = str('buf');
  if (buf.length) draw.push(`大きさ ${show(buf)}`);
  const tex = median(items.map(r => r.data?.tex));
  if (tex !== undefined) draw.push(`テクスチャ 中央値 ${tex} 枚`);
  const geo = median(items.map(r => r.data?.geo));
  if (geo !== undefined) draw.push(`ジオメトリ 中央値 ${geo} 個`);
  const gpu = str('gpu');
  if (gpu.length) draw.push(`GPU ${show(gpu, 3)}`);
  if (draw.length) lines.push(`- 描画: ${draw.join(' / ')}`);
  return lines;
}

/**
 * WebGL が使えない環境 (src/main.ts の createRenderer) の内訳。ブラウザが添えた理由と、
 * WebGL1 なら作れたか (作れたなら端末かブラウザが WebGL2 だけを止めている)・WebGL2 の API が
 * 無いか (無ければブラウザが古い)。真偽値でないもの (改造したページから) は数えない
 */
function glUnavailableDetail(items) {
  const parts = [`理由: ${show(tally(items.map(r => String(r.data?.message ?? ''))), 3)}`];
  const gl1 = items.filter(r => r.data?.webgl1 === true).length;
  if (gl1) parts.push(`WebGL1 なら作れた ${gl1} 件`);
  const noApi = items.filter(r => r.data?.webgl2Api === false).length;
  if (noApi) parts.push(`WebGL2 の API が無い ${noApi} 件`);
  return parts.join(' / ');
}

async function main() {
  const args = process.argv.slice(2);
  const opt = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const site = opt('--site');
  const out = opt('--out');
  const ack = opt('--ack');
  const all = args.includes('--all');
  const base = process.env.TELEMETRY_URL ?? '';
  const token = process.env.TELEMETRY_TOKEN ?? '';
  if (!site) throw new Error('--site が要ります (matsue / hiroshima / fukuyama)');
  if (!base || !token) throw new Error('環境変数 TELEMETRY_URL と TELEMETRY_TOKEN が要ります');

  const url = (suffix, params) => {
    const u = new URL(base);
    u.pathname = u.pathname.replace(/\/$/, '') + suffix;
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
    return u;
  };
  const call = async (u, init) => {
    const res = await fetch(u, { ...init, headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`${u.pathname}: HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 200)}`);
    return res.json();
  };

  if (ack !== undefined) {
    if (!/^\d+$/.test(ack)) throw new Error(`--ack には番号を渡してください (${JSON.stringify(ack)})`);
    const r = await call(url('/ack', { site, upto: ack }), { method: 'POST' });
    console.log(`${site}: ${r.notified} 番までを通知済みにしました`);
    return;
  }
  const r = await call(url('', all ? { site, since: 0 } : { site }));
  // last は GITHUB_OUTPUT を通って次のステップの --ack に渡るので、数でなければ止める
  // (改行などが混じると、ほかの出力を書き足せてしまう)
  if (!Number.isSafeInteger(r.last) || r.last < 0) throw new Error(`Worker の応答の last が番号ではない (${JSON.stringify(r.last)})`);
  // --all は通知済みの分も返すので、抜けを数えても意味が無い
  const dropped = all ? 0 : droppedCount(r);
  const { count, markdown } = summarize(r.records, dropped);
  console.log(`${site}: 記録 ${r.records.length} 件 (通知する件数 ${count}、うち消えた記録 ${dropped}、最後の番号 ${r.last}、通知済み ${r.notified})`);
  if (markdown) console.log(markdown);
  if (out) await writeFile(out, markdown);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `count=${count}\nlast=${r.last}\n`);
}

// tests/ から import されたときは実行しない
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); });
}
