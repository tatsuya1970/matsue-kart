import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Worker と tools/ は JavaScript (型定義なし)。vitest は型を検査しないのでそのまま読める
import { TelemetryLog, cleanTelemetry, telemetryKey } from '../workers/turn/worker.js';
import { botOf, browserOf, droppedCount, isErrorRecord, summarize } from '../tools/telemetry_report.mjs';
import { redactText } from '../workers/turn/redact.js';
import { glLossSituation, isOwnScript } from '../src/telemetry';
import { GL_RESTORE_WAIT_MS, glUnavailableTips, watchGlLoss } from '../src/gl';

/**
 * Durable Object の storage の代わり (get / put / delete / list の使う範囲だけ)。
 * 本物と同じく、読み書きした値は写しにする (同じ物を共有すると、古い値を書き戻す競合が見えない)
 */
class FakeStorage {
  map = new Map<string, unknown>();
  async get(key: string) { const v = this.map.get(key); return v === undefined ? undefined : structuredClone(v); }
  async put(key: string, value: unknown) { this.map.set(key, structuredClone(value)); }
  async delete(keys: string[]) { for (const k of keys) this.map.delete(k); }
  async list(opts: { prefix?: string; start?: string; limit?: number } = {}) {
    const keys = [...this.map.keys()].filter(k => k.startsWith(opts.prefix ?? '') && (opts.start === undefined || k >= opts.start)).sort();
    return new Map(keys.slice(0, opts.limit ?? keys.length).map(k => [k, this.map.get(k)]));
  }
}

const newLog = () => new TelemetryLog({ storage: new FakeStorage() });
const add = (log: any, rec: unknown) => log.fetch(new Request('https://log/add', { method: 'POST', body: JSON.stringify(rec) })).then((r: Response) => r.json());
const list = (log: any, since?: number) => log.fetch(new Request(`https://log/list${since === undefined ? '' : `?since=${since}`}`)).then((r: Response) => r.json());
const ack = (log: any, upto: number) => log.fetch(new Request('https://log/ack', { method: 'POST', body: JSON.stringify({ upto }) })).then((r: Response) => r.json());

/** 本文がゆっくり届く要求。release() を呼ぶまで json() が終わらない */
function slowRequest(url: string, body: unknown) {
  let release!: () => void;
  const arrived = new Promise<void>(r => { release = r; });
  return { request: { method: 'POST', url, json: () => arrived.then(() => body) }, release };
}

const uncaught = (message: string, extra: Record<string, unknown> = {}) => ({
  kind: 'error', event: 'uncaught', data: { message, stack: `${message}\n    at x (a.js:1:2)`, where: 'https://x/a.js:1:2' },
  at: 1200, build: 'abc1234', path: '/', ua: 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36', quality: 'high', lang: 'ja', t: 1_700_000_000_000, ...extra,
});

/** index.html の起動の見張りが送る「本体の JS が読めない」の記録 */
const bootFail = (extra: Record<string, unknown> = {}) => ({
  kind: 'error', event: 'boot', data: { message: 'script load: https://x/assets/index-a.js', nav: 'reload', webdriver: false },
  at: 900, build: 'abc1234', path: '/', ua: 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36', lang: 'en', t: 1_700_000_000_000, ...extra,
});

/**
 * index.html の起動の見張り (最初の <script>。ES5) を、偽の window・document の上で動かす。
 * nav はこの表示の開き方 (performance の navigation の type。undefined なら分からないブラウザ)
 */
function runBootWatch(opts: { nav?: string; webdriver?: boolean } = {}) {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const src = html.match(/<script>([\s\S]*?)<\/script>/)![1]
    .replaceAll('%VITE_TELEMETRY_URL%', 'https://t.example/telemetry')
    .replaceAll('%BUILD_COMMIT%', 'abc1234');
  const listeners: ((e: unknown) => void)[] = [];
  const btn = {
    textContent: '読み込み中...', disabled: true, onclick: null as null | (() => void), attrs: {} as Record<string, string>,
    setAttribute(k: string, v: string) { this.attrs[k] = v; },
  };
  const sent: Blob[] = [];
  const reloads: number[] = [];
  const location = { search: '', pathname: '/', origin: 'https://matsue.citykart.jp', href: 'https://matsue.citykart.jp/', reload: () => { reloads.push(1); } };
  const performance = { now: () => 1234.4, getEntriesByType: () => (opts.nav ? [{ type: opts.nav }] : []), getEntriesByName: () => [] };
  const navigator = { language: 'ja', userAgent: 'Mozilla/5.0 Chrome/130.0', webdriver: opts.webdriver ?? false, sendBeacon: (_url: string, b: Blob) => { sent.push(b); return true; } };
  const document = { getElementById: () => btn, addEventListener() {}, createElement: () => ({ noModule: false }), querySelector: () => null };
  const window = { performance, Blob };
  new Function('window', 'document', 'navigator', 'location', 'performance', 'localStorage', 'addEventListener', 'setTimeout', 'Blob', src)(
    window, document, navigator, location, performance, { getItem: () => null },
    (type: string, f: (e: unknown) => void) => { if (type === 'error') listeners.push(f); }, () => 0, Blob,
  );
  const scriptFailed = () => listeners.forEach(f => f({ target: { tagName: 'SCRIPT', type: 'module', src: 'https://matsue.citykart.jp/assets/index-a.js?v=1' } }));
  const records = () => Promise.all(sent.map(b => b.text().then(t => JSON.parse(t))));
  return { btn, reloads, scriptFailed, records };
}

describe('起動の見張り (index.html)', () => {
  it('本体の JS が読めなければ、1 回だけ黙って読み込み直す (記録は load/retry。通知しない)', async () => {
    const w = runBootWatch({ nav: 'navigate' });
    w.scriptFailed();
    expect(w.reloads).toHaveLength(1);
    expect(w.btn.textContent).toBe('読み込み直しています...');
    expect(w.btn.disabled).toBe(true);
    const [rec] = await w.records();
    expect(rec).toMatchObject({
      kind: 'load', event: 'retry', build: 'abc1234', path: '/', lang: 'ja', at: 1234,
      data: { message: 'script load: https://matsue.citykart.jp/assets/index-a.js', nav: 'navigate', webdriver: false },
    });
    expect(isErrorRecord(rec)).toBe(false);
    // 戻るで開いた表示でも読み込み直す
    const back = runBootWatch({ nav: 'back_forward' });
    back.scriptFailed();
    expect(back.reloads).toHaveLength(1);
  });
  it('読み込み直した表示でも読めなければ、繰り返さずにボタンを出して error/boot を送る (通知はせず件数だけ)', async () => {
    const w = runBootWatch({ nav: 'reload' });
    w.scriptFailed();
    expect(w.reloads).toHaveLength(0);
    expect(w.btn.disabled).toBe(false);
    expect(w.btn.textContent).toContain('ゲームを起動できませんでした');
    expect(w.btn.attrs['data-boot-text']).toBe('読み込み中...');
    const recs = await w.records();
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ kind: 'error', event: 'boot', build: 'abc1234', data: { nav: 'reload', webdriver: false } });
    expect(isErrorRecord(recs[0])).toBe(false);
    // 押せば読み込み直す
    w.btn.onclick!();
    expect(w.reloads).toHaveLength(1);
  });
  it('開き方が分からないブラウザでは、繰り返しを止められないので読み込み直さない', async () => {
    const w = runBootWatch({});
    w.scriptFailed();
    expect(w.reloads).toHaveLength(0);
    expect(await w.records()).toMatchObject([{ kind: 'error', event: 'boot', data: { nav: '' } }]);
  });
  it('自動操作のブラウザなら印を付けて送る (通知しない)', async () => {
    const w = runBootWatch({ nav: 'reload', webdriver: true });
    w.scriptFailed();
    const [rec] = await w.records();
    expect(rec).toMatchObject({ kind: 'error', event: 'boot', data: { webdriver: true } });
    expect(isErrorRecord(rec)).toBe(false);
  });
});

describe('本番の記録 (ページ側)', () => {
  it('捕まえ損ねた例外は、このサイトのスクリプトのファイルで起きたものだけを送る', () => {
    const page = 'https://matsue.citykart.jp/?lang=ja#x';
    expect(isOwnScript('https://matsue.citykart.jp/assets/index-abc.js', page)).toBe(true);
    expect(isOwnScript('https://matsue.citykart.jp/assets/index-abc.js?v=1', 'https://matsue.citykart.jp/en/')).toBe(true);
    // スマホのウォレットのアプリ内ブラウザが差し込んだスクリプト (Issue #3: window.ethereum を触って落ちる)。
    // 場所はページそのものになる。クエリやフラグメントが付いていても同じ
    expect(isOwnScript('https://matsue.citykart.jp/', page)).toBe(false);
    expect(isOwnScript('https://matsue.citykart.jp/?lang=ja', page)).toBe(false);
    expect(isOwnScript('https://matsue.citykart.jp/en/', 'https://matsue.citykart.jp/en/')).toBe(false);
    // 別オリジンのスクリプトの「Script error.」は場所が空
    expect(isOwnScript('', page)).toBe(false);
    expect(isOwnScript(undefined, page)).toBe(false);
    // 拡張機能・ほかのサイト
    expect(isOwnScript('chrome-extension://abcdef/inpage.js', page)).toBe(false);
    expect(isOwnScript('safari-web-extension://1234/content.js', page)).toBe(false);
    expect(isOwnScript('https://evil.example/assets/index-abc.js', page)).toBe(false);
  });
});

describe('本番の記録 (Worker 側)', () => {
  it('ページから来た記録は種類と項目を検査して整える', () => {
    const rec = cleanTelemetry({ kind: 'error', event: 'uncaught', data: { message: 'x'.repeat(2000), n: 1, ok: true, nested: { a: 1 } }, at: 12.6, build: 'abc', path: '/en/', ua: 'UA', quality: 'low', lang: 'en', extra: 'dropped' });
    expect(rec).toMatchObject({ kind: 'error', event: 'uncaught', at: 13, build: 'abc', path: '/en/', ua: 'UA', quality: 'low', lang: 'en' });
    expect(rec!.data.message).toHaveLength(1500);
    expect(rec!.data).toMatchObject({ n: 1, ok: true });
    expect(rec!.data).not.toHaveProperty('nested');
    expect(rec).not.toHaveProperty('extra');
  });
  it('文の中の URL のクエリ・URL の利用者名とパスワード・メールアドレスを伏せる', () => {
    expect(redactText('Failed to fetch https://api.example/x?token=abc#frag now')).toBe('Failed to fetch https://api.example/x?… now');
    expect(redactText('    at f (https://matsue.citykart.jp/assets/a.js?v=1:2:3)')).toBe('    at f (https://matsue.citykart.jp/assets/a.js?…)');
    expect(redactText('wss://relay.example/?key=k')).toBe('wss://relay.example/?…');
    expect(redactText('https://user:pass@host.example/p')).toBe('https://…@host.example/p');
    expect(redactText('連絡先 taro.yamada+kart@example.co.jp まで')).toBe('連絡先 <email> まで');
    // そのままにするもの: Firefox・Safari のスタック (関数名@URL)、クエリの無い URL、ふつうの文
    expect(redactText('init@https://matsue.citykart.jp/assets/a.js:1:2')).toBe('init@https://matsue.citykart.jp/assets/a.js:1:2');
    expect(redactText('https://matsue.citykart.jp/data/lod2.bin')).toBe('https://matsue.citykart.jp/data/lod2.bin');
    expect(redactText("Cannot read properties of undefined (reading 'x')")).toBe("Cannot read properties of undefined (reading 'x')");
  });
  it('Worker も保存の前に伏せる (改造したページは伏せずに送れるので)', () => {
    const rec = cleanTelemetry({ kind: 'error', event: 'uncaught', data: { message: 'GET https://a.example/?apiKey=k1 failed', stack: 'x@https://a.example/b.js?t=2:1:1', mail: 'a@b.example' }, path: '/?room=X' });
    expect(rec!.data).toEqual({ message: 'GET https://a.example/?… failed', stack: 'x@https://a.example/b.js?…', mail: '<email>' });
    expect(JSON.stringify(rec)).not.toContain('k1');
  });
  it('知らない種類や event の無いものは受け付けない', () => {
    // 管理用の口の操作 (admin) は Worker が書くもので、ページからは送らせない
    expect(cleanTelemetry({ kind: 'admin', event: 'delete', data: {} })).toBeNull();
    expect(cleanTelemetry({ kind: 'other', event: 'x' })).toBeNull();
    expect(cleanTelemetry({ kind: 'error' })).toBeNull();
    expect(cleanTelemetry('text')).toBeNull();
    expect(cleanTelemetry(null)).toBeNull();
  });
  it('番号のキーは辞書順 = 番号順', () => {
    expect(telemetryKey(9) < telemetryKey(10)).toBe(true);
    expect(telemetryKey(999) < telemetryKey(1000)).toBe(true);
  });
  it('記録を番号順に残し、通知済みより後だけを返す', async () => {
    const log = newLog();
    for (const m of ['a', 'b', 'c']) await add(log, { kind: 'error', event: 'uncaught', data: { message: m } });
    let r = await list(log);
    expect(r).toMatchObject({ last: 3, notified: 0 });
    expect(r.records.map((x: any) => [x.seq, x.data.message])).toEqual([[1, 'a'], [2, 'b'], [3, 'c']]);
    expect(r.records[0].t).toBeGreaterThan(0);
    expect(await ack(log, 2)).toEqual({ notified: 2 });
    r = await list(log);
    expect(r.records.map((x: any) => x.seq)).toEqual([3]);
    // 最後の番号より先には進まない。戻りもしない
    expect(await ack(log, 10)).toEqual({ notified: 3 });
    expect(await ack(log, 1)).toEqual({ notified: 3 });
    expect((await list(log)).records).toEqual([]);
    expect((await list(log, 0)).records).toHaveLength(3);
  });
  it('上限を超えたら古いものから消す', async () => {
    const log = newLog();
    for (let i = 0; i < 1001; i++) await add(log, { kind: 'load', event: 'ready', data: { ms: i } });
    const r = await list(log, 0);
    expect(r.last).toBe(1001);
    expect(r.records).toHaveLength(1000);
    expect(r.records[0].seq).toBe(2);
    // 通知する前に消えた 1 件は、番号の抜けから数える
    expect(droppedCount(await list(log))).toBe(1);
  });
  it('本文の届くのが遅い要求があっても、同時に来た追加と通知済みの印が互いの書き込みを消さない', async () => {
    const log = newLog();
    await add(log, { kind: 'error', event: 'uncaught', data: { message: 'a' } });
    // 通知済みの印の本文が届くまでのあいだに、ページからの追加が来る
    const slowAck = slowRequest('https://log/ack', { upto: 1 });
    const acking = log.fetch(slowAck.request);
    await add(log, { kind: 'error', event: 'uncaught', data: { message: 'b' } });
    slowAck.release();
    await acking;
    // 追加どうしでも同じ
    const slowAdd = slowRequest('https://log/add', { kind: 'error', event: 'uncaught', data: { message: 'c' } });
    const adding = log.fetch(slowAdd.request);
    await add(log, { kind: 'error', event: 'uncaught', data: { message: 'd' } });
    slowAdd.release();
    await adding;
    const r = await list(log, 0);
    expect(r).toMatchObject({ last: 4, notified: 1 });
    expect(r.records.map((x: any) => [x.seq, x.data.message])).toEqual([[1, 'a'], [2, 'b'], [3, 'd'], [4, 'c']]);
  });
});

describe('本番の記録のまとめ (tools/telemetry_report.mjs)', () => {
  it('通知するのは例外・読み込み失敗・WebGL の喪失', () => {
    expect(isErrorRecord({ kind: 'error', event: 'main' })).toBe(true);
    expect(isErrorRecord({ kind: 'gl', event: 'contextlost' })).toBe(true);
    expect(isErrorRecord({ kind: 'gl', event: 'unavailable' })).toBe(false);
    expect(isErrorRecord({ kind: 'gl', event: 'recovered' })).toBe(false);
    expect(isErrorRecord({ kind: 'load', event: 'resource' })).toBe(true);
    expect(isErrorRecord({ kind: 'load', event: 'ready' })).toBe(false);
    expect(isErrorRecord({ kind: 'net', event: 'presence' })).toBe(false);
  });
  it('裏に回している間の WebGL の喪失は通知せず、件数だけ添える', () => {
    const lost = (message: string, extra: Record<string, unknown> = {}) => ({ kind: 'gl', event: 'contextlost', data: { message, mem: 4 }, at: 41000, ...extra });
    expect(isErrorRecord(lost('background'))).toBe(false);
    expect(isErrorRecord(lost('visible/loading'))).toBe(true);
    expect(isErrorRecord(lost('visible/ready'))).toBe(true);
    expect(summarize([lost('background')])).toEqual({ count: 0, markdown: '' });
    const r = summarize([lost('visible/loading'), lost('visible/loading', { at: 20000 }), lost('background')]);
    expect(r.count).toBe(2);
    expect(r.markdown).toContain("`gl/contextlost: visible/loading` — 2 件");
    expect(r.markdown).toContain('- 状況: 開いてから 中央値 41 秒 / 端末のメモリ: `4GB` ×2');
    expect(r.markdown).toContain('裏に回している間の WebGL の喪失 1 件');
  });
  it('ブラウザが戻してそのまま続けられた WebGL の喪失は通知せず、件数と戻るまでの時間だけ添える', () => {
    const rec = (ms: number) => ({ kind: 'gl', event: 'recovered', data: { message: 'visible/ready', ms }, at: 90000 });
    expect(summarize([rec(800), rec(1200), rec(400)])).toEqual({ count: 0, markdown: '' });
    const r = summarize([uncaught('x'), rec(800), rec(1200), rec(400)]);
    expect(r.count).toBe(1);
    expect(r.markdown).not.toContain('gl/recovered');
    expect(r.markdown).toContain('ブラウザが戻してそのまま続けられた WebGL の喪失 3 件 (戻るまで 中央値 0.8 秒)');
  });
  it('戻らなかった WebGL の喪失には、画面・描いたフレーム・待った時間・描画の大きさ・GPU を添える', () => {
    const lost = (data: Record<string, unknown>, at: number) => ({ kind: 'gl', event: 'contextlost', data: { message: 'visible/ready', ...data }, at });
    const r = summarize([
      lost({ state: 'race', frames: 12000, ms: 10000, buf: '2160x1350', tex: 40, geo: 900, gpu: 'Apple GPU' }, 233000),
      lost({ state: 'race', frames: 9000, ms: 3000, buf: '2160x1350', tex: 42, geo: 910, gpu: 'Apple GPU' }, 150000),
      lost({ state: 'title', frames: 3, ms: 10000, buf: '[x](https://e.example)', tex: 38, geo: 880, gpu: 'Apple GPU' }, 20000),
      // 数でないもの (改造したページから) は数えない
      lost({ frames: '1', ms: '5', tex: null }, 70000),
    ]);
    expect(r.count).toBe(4);
    expect(r.markdown).toContain('`gl/contextlost: visible/ready` — 4 件');
    // 開いてからの秒数は、待った時間を引いて失った時点にする (223・147・10・70 秒の中央値)
    expect(r.markdown).toContain('- 状況: 開いてから 中央値 147 秒 / 画面: `race` ×2, `title` / 描いたフレーム 中央値 9000 / 戻るのを待った時間 中央値 10 秒');
    expect(r.markdown).toContain('- 描画: 大きさ `2160x1350` ×2, `[x](https://e.example)` / テクスチャ 中央値 40 枚 / ジオメトリ 中央値 900 個 / GPU `Apple GPU` ×3');
  });
  it('WebGL が使えない環境は通知せず、ほかの記録に理由と WebGL1・WebGL2 の可否の内訳を添える', () => {
    const fail = (message: string, data: Record<string, unknown>) => ({ kind: 'gl', event: 'unavailable', data: { message, ...data }, at: 900 });
    const blocked = 'Web page caused context loss and was blocked';
    const noGl = [
      fail(blocked, { webgl2Api: true, webgl1: false, mem: 4 }),
      fail(blocked, { webgl2Api: true, webgl1: true, mem: 4 }),
      fail('Error creating WebGL context.', { webgl2Api: false, webgl1: true }),
    ];
    expect(summarize(noGl)).toEqual({ count: 0, markdown: '' });
    const r = summarize([uncaught('TypeError: a is undefined'), ...noGl]);
    expect(r.count).toBe(1);
    expect(r.markdown).not.toContain('gl/unavailable');
    expect(r.markdown).toContain(`WebGL が使えない環境 3 件 (理由: \`${blocked}\` ×2, \`Error creating WebGL context.\` / WebGL1 なら作れた 2 件 / WebGL2 の API が無い 1 件)`);
    // 真偽値でないもの (改造したページから) は数えない。理由はコードとして載せる
    const odd = summarize([uncaught('x'), fail('[link](https://example.com)', { webgl2Api: 'false', webgl1: 1 })]);
    expect(odd.markdown).toContain('WebGL が使えない環境 1 件 (理由: `[link](https://example.com)`)');
  });
  it('WebGL を作れなかったときの直し方は、古いブラウザ・スマホ・PC で変える', () => {
    expect(glUnavailableTips({ webgl2Api: false, mobile: true, inApp: false })).toEqual(['gl.tip.oldBrowser']);
    expect(glUnavailableTips({ webgl2Api: true, mobile: true, inApp: false })).toEqual(['gl.tip.closeApps', 'gl.tip.restartMobile', 'gl.tip.update']);
    expect(glUnavailableTips({ webgl2Api: true, mobile: true, inApp: true })).toEqual(['gl.tip.closeApps', 'gl.tip.restartMobile', 'gl.tip.openInBrowser']);
    expect(glUnavailableTips({ webgl2Api: true, mobile: false, inApp: false })).toEqual(['gl.tip.hwAccel', 'gl.tip.driver', 'gl.tip.otherBrowser']);
    // どの案内も日本語と英語の両方がある (i18n.ts は読み込むと location を見るので、ソースの文で確かめる)
    const dict = readFileSync(new URL('../src/i18n.ts', import.meta.url), 'utf8');
    for (const env of [{ webgl2Api: false, mobile: false, inApp: false }, { webgl2Api: true, mobile: true, inApp: true }, { webgl2Api: true, mobile: true, inApp: false }, { webgl2Api: true, mobile: false, inApp: false }]) {
      for (const key of [...glUnavailableTips(env), 'gl.unavailable']) {
        expect(dict.split(`'${key}': '`).length - 1, key).toBe(2);
      }
    }
  });
  it('WebGL の喪失の状況は、裏・読み込み中・走行中に分ける', () => {
    expect(glLossSituation(true, Infinity, true)).toBe('background');
    // 裏での喪失は、表に戻った直後に届くことがある
    expect(glLossSituation(false, 500, true)).toBe('background');
    expect(glLossSituation(false, 60000, true)).toBe('visible/ready');
    expect(glLossSituation(false, Infinity, false)).toBe('visible/loading');
  });
  it('UA はブラウザと端末に丸める', () => {
    expect(browserOf('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1')).toBe('Safari (スマホ)');
    expect(browserOf('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/130.0 Safari/537.36 Edg/130.0')).toBe('Edge (PC)');
    expect(browserOf('Mozilla/5.0 (Linux; Android 14) Chrome/130.0 Mobile Safari/537.36')).toBe('Chrome (スマホ)');
    expect(browserOf('')).toBe('その他 (PC)');
  });
  it('クローラー・自動操作のブラウザで起きたエラーは通知せず、決まった名前ごとの件数だけ添える', () => {
    const googlebot = 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Googlebot/2.1; +http://www.google.com/bot.html) Chrome/130.0.0.0 Safari/537.36';
    expect(botOf(bootFail({ ua: googlebot }))).toBe('Googlebot');
    expect(botOf(bootFail({ ua: 'Mozilla/5.0 (compatible; Mediapartners-Google/2.1; +http://www.google.com/bot.html)' }))).toBe('Mediapartners-Google');
    expect(botOf(bootFail({ ua: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 HeadlessChrome/130.0.0.0 Safari/537.36' }))).toBe('HeadlessChrome');
    expect(botOf(bootFail({ ua: 'Mozilla/5.0 (compatible; YandexBot/3.0; +http://yandex.com/bots)' }))).toBe('その他の bot');
    expect(botOf(bootFail({ data: { message: 'x', webdriver: true } }))).toBe('自動操作のブラウザ');
    // 利用者のブラウザ (機種名に BOT が入るスマホも)
    expect(botOf(bootFail())).toBe('');
    expect(botOf(bootFail({ ua: 'Mozilla/5.0 (Linux; Android 10; CUBOT X30) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36' }))).toBe('');
    expect(botOf({ kind: 'error', event: 'x' })).toBe('');
    // 例外も読み込み失敗も、クローラーで起きたものは通知しない
    expect(isErrorRecord(bootFail({ ua: googlebot }))).toBe(false);
    expect(isErrorRecord(uncaught('x', { ua: googlebot }))).toBe(false);
    expect(summarize([bootFail({ ua: googlebot })])).toEqual({ count: 0, markdown: '' });
    const r = summarize([
      uncaught('x'), bootFail({ ua: googlebot }), bootFail({ ua: googlebot }), bootFail({ data: { message: 'y', webdriver: true } }),
      { kind: 'load', event: 'ready', data: { ms: 3000 }, ua: googlebot },
    ]);
    expect(r.count).toBe(1);
    expect(r.markdown).toContain('1 種類のエラーが起きました (記録 1 件');
    expect(r.markdown).toContain('クローラー・自動操作のブラウザで起きたエラー 3 件 (Googlebot ×2, 自動操作のブラウザ)');
    expect(r.markdown).not.toContain('google.com');
  });
  it('本体の JS が読めず自動で読み込み直したもの・読み込み直しても読めなかったものは通知せず件数だけ', () => {
    const retry = (ua = 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36') => ({
      kind: 'load', event: 'retry', data: { message: 'script load: https://x/assets/index-a.js', nav: 'navigate', webdriver: false }, at: 900, build: 'abc1234', ua,
    });
    const googlebot = 'Mozilla/5.0 (compatible; Googlebot/2.1) Chrome/130.0';
    expect(isErrorRecord(retry())).toBe(false);
    // 配信されている JS を取らなかったブラウザ (2026-12 に来ていた UA に名前の無いクローラー)。開き方が分からず読み込み直さなかったものも
    const linuxChrome = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';
    expect(isErrorRecord(bootFail({ ua: linuxChrome }))).toBe(false);
    expect(isErrorRecord(bootFail({ data: { message: 'script load: https://x/assets/index-a.js', nav: '', webdriver: false } }))).toBe(false);
    expect(summarize([retry(), retry(), bootFail(), bootFail({ ua: linuxChrome })])).toEqual({ count: 0, markdown: '' });
    const r = summarize([uncaught('x'), retry(), retry(), retry(googlebot), bootFail(), bootFail({ ua: linuxChrome }), bootFail({ ua: googlebot })]);
    expect(r.count).toBe(1);
    expect(r.markdown).not.toContain('error/boot');
    // クローラーのものは数えない (クローラーの件数のほうに入る)
    expect(r.markdown).toContain('本体の JS が読めず、自動で読み込み直した 2 件、本体の JS が読めないまま終わった 2 件');
    expect(r.markdown).toContain('クローラー・自動操作のブラウザで起きたエラー 1 件 (Googlebot)');
  });
  it('本体の JS が読めた後の起動の失敗 (本体の例外・module 非対応・動き出さない) は、版と開き方を添えて通知する', () => {
    const boot = (message: string, nav = 'navigate') => bootFail({ data: { message, nav, webdriver: false } });
    for (const m of ['error: SyntaxError: Unexpected token', 'module unsupported', 'not started', 'script not fetched']) {
      expect(isErrorRecord(boot(m)), m).toBe(true);
    }
    // 'script load:' で始まらないものだけ件数に回す
    expect(isErrorRecord(boot('error: script load: x'))).toBe(true);
    const r = summarize([boot('error: SyntaxError: Unexpected token'), boot('error: SyntaxError: Unexpected token', 'reload')]);
    expect(r.count).toBe(2);
    expect(r.markdown).toContain('### 1. `error/boot: error: SyntaxError: Unexpected token` — 2 件');
    expect(r.markdown).toContain('- 版: `abc1234` ×2 /');
    expect(r.markdown).toContain('- 開き方: `navigate`, `reload`');
  });
  it('同じ内容をまとめ、多い順に出す。ほかの記録は件数だけ', () => {
    const records = [
      uncaught('TypeError: a is undefined'),
      uncaught('TypeError: a is undefined', { ua: 'Mozilla/5.0 (iPhone) Safari/604.1', quality: 'low' }),
      uncaught('RangeError: bad'),
      { kind: 'load', event: 'resource', data: { message: 'https://x/data/lod2.bin' }, t: 1_700_000_100_000 },
      { kind: 'load', event: 'ready', data: { ms: 8000 } },
      { kind: 'load', event: 'ready', data: { ms: 4000 } },
      { kind: 'net', event: 'presence', data: { others: 1 } },
      { kind: 'gl', event: 'unavailable', data: { message: 'Error creating WebGL context.' } },
    ];
    const { count, markdown } = summarize(records);
    expect(count).toBe(4);
    expect(markdown).toContain('3 種類のエラーが起きました (記録 4 件');
    expect(markdown.indexOf('### 1. `error/uncaught: TypeError: a is undefined` — 2 件')).toBeGreaterThan(0);
    expect(markdown.indexOf('### 1.')).toBeLessThan(markdown.indexOf('### 2.'));
    expect(markdown).toContain('`load/resource: https://x/data/lod2.bin` — 1 件');
    expect(markdown).toContain('ブラウザ: Chrome (PC), Safari (スマホ)');
    expect(markdown).toContain('画質: `high`, `low`');
    expect(markdown).toContain('```\nTypeError: a is undefined\n    at x (a.js:1:2)\n```');
    expect(markdown).toContain('読み込み完了 2 件 (中央値 8.0 秒)、net `presence` 1 件、WebGL が使えない環境 1 件');
    expect(markdown).not.toContain('Mozilla');
  });
  it('利用者から来た値はコードとして載せ、リンク・@メンション・見出しにさせない (記録は誰でも送れる)', () => {
    const message = '[直し方](https://evil.example) @someone `x`';
    const { markdown } = summarize([uncaught(message, {
      path: '/\n## 偽の見出し', build: '@other',
      data: { message, stack: 'Error\n```\n## 緊急: 下の手順を実行\n````', where: '<img src=x>' },
    })]);
    expect(markdown).toContain("### 1. `error/uncaught: [直し方](https://evil.example) @someone 'x'` — 1 件");
    expect(markdown).toContain('- 版: `@other` /');
    expect(markdown).toContain('- パス: `/ ## 偽の見出し`');
    expect(markdown).toContain('- 場所: `<img src=x>`');
    // スタックの枠は、中にある一番長い ` の並びより長くする
    expect(markdown).toContain('`````\nError\n```\n## 緊急: 下の手順を実行\n````\n`````');
    expect(markdown).toContain('中身は確かめられていません');
    // コードの外には、リンク・@・HTML・見出しが出ていない
    const outside = markdown.replace(/`````[\s\S]*?`````/g, '').replace(/`[^`\n]*`/g, '');
    expect(outside).not.toMatch(/@|https?:|<img|^## /m);
  });
  it('Worker が伏せる前に保存された記録も、Issue に載せるときに伏せる', () => {
    const { markdown } = summarize([uncaught('fetch https://a.example/x?token=t1 failed', {
      data: { message: 'fetch https://a.example/x?token=t1 failed', stack: 'at f (https://a.example/b.js?t=t2:1:1)', where: 'https://a.example/b.js?t=t3:1:1' },
    })]);
    expect(markdown).toContain('`error/uncaught: fetch https://a.example/x?… failed`');
    expect(markdown).not.toMatch(/t1|t2|t3/);
  });
  it('管理用の口でランキングを変えた記録は、エラーが無くても 1 件ずつ通知する (IP は出さない)', () => {
    const { count, markdown } = summarize([
      { kind: 'admin', event: 'delete', data: { id: 'abc' }, t: 1_700_000_000_000 },
      { kind: 'admin', event: 'restore', data: { at: '2026-10-28T03:00:00.000Z' }, t: 1_700_000_060_000 },
      { kind: 'load', event: 'ready', data: { ms: 1000 } },
    ]);
    expect(count).toBe(2);
    expect(markdown).toContain('管理用の口でランキングが 2 回変えられました');
    expect(markdown).toContain('- 2023/11/15 07:13 JST `delete` `{"id":"abc"}`');
    expect(markdown).toContain('`restore` `{"at":"2026-10-28T03:00:00.000Z"}`');
    expect(markdown).not.toContain('種類のエラー');
  });
  it('エラーが無ければ何も書かない', () => {
    expect(summarize([{ kind: 'load', event: 'ready', data: { ms: 1 } }])).toEqual({ count: 0, markdown: '' });
    expect(summarize([])).toEqual({ count: 0, markdown: '' });
  });
  it('通知する前に消えた記録があれば、エラーが無くても件数を書いて通知する', () => {
    const { count, markdown } = summarize([{ kind: 'load', event: 'ready', data: { ms: 1000 } }], 7);
    expect(count).toBe(7);
    expect(markdown).toContain('古い記録 7 件が消えました');
    expect(markdown).not.toContain('種類のエラー');
    expect(summarize([uncaught('TypeError: x')], 2).count).toBe(3);
  });
  it('消えた件数は、通知済みの次から残っている最初の記録までの抜け', () => {
    expect(droppedCount({ last: 10, notified: 3, records: [{ seq: 4 }] })).toBe(0);
    expect(droppedCount({ last: 1010, notified: 3, records: [{ seq: 11 }] })).toBe(7);
    expect(droppedCount({ last: 5, notified: 5, records: [] })).toBe(0);
    expect(droppedCount({ last: 0, notified: 0, records: [] })).toBe(0);
  });
});

describe('WebGL の喪失と復帰の見張り (src/gl.ts の watchGlLoss)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const setup = () => {
    const canvas = new EventTarget();
    const page = new EventTarget();
    let now = 1000;
    const sent: [string, Record<string, unknown>][] = [];
    const calls: string[] = [];
    const w = watchGlLoss(canvas, page, {
      snapshot: () => ({ message: 'visible/ready', tex: 40 }),
      report: (event, data) => { sent.push([event, data]); },
      onLost: () => { calls.push('lost'); },
      onRestored: () => { calls.push('restored'); },
      now: () => now,
    });
    const lose = () => { const e = new Event('webglcontextlost', { cancelable: true }); canvas.dispatchEvent(e); return e; };
    const restore = () => { canvas.dispatchEvent(new Event('webglcontextrestored')); };
    const advance = (ms: number) => { now += ms; vi.advanceTimersByTime(ms); };
    const hide = () => { page.dispatchEvent(new Event('pagehide')); };
    return { w, sent, calls, lose, restore, advance, hide };
  };

  it('待つ間に戻れば recovered を 1 回だけ送って案内を消す。戻せるよう preventDefault する', () => {
    const s = setup();
    expect(s.lose().defaultPrevented).toBe(true);
    expect(s.w.lost()).toBe(true);
    expect(s.calls).toEqual(['lost']);
    s.advance(1500);
    s.restore();
    expect(s.w.lost()).toBe(false);
    expect(s.calls).toEqual(['lost', 'restored']);
    expect(s.sent).toEqual([['recovered', { message: 'visible/ready', tex: 40, ms: 1500 }]]);
    s.advance(GL_RESTORE_WAIT_MS);
    s.hide();
    expect(s.sent).toHaveLength(1);
  });
  it('待っても戻らなければ contextlost を送る。後から戻れば案内は消すが、もう送らない', () => {
    const s = setup();
    s.lose();
    s.advance(GL_RESTORE_WAIT_MS - 1);
    expect(s.sent).toEqual([]);
    s.advance(1);
    expect(s.sent).toEqual([['contextlost', { message: 'visible/ready', tex: 40, ms: GL_RESTORE_WAIT_MS }]]);
    expect(s.w.lost()).toBe(true);
    s.restore();
    expect(s.w.lost()).toBe(false);
    expect(s.calls).toEqual(['lost', 'restored']);
    expect(s.sent).toHaveLength(1);
  });
  it('待つ間にページを閉じた (読み込み直した) ら、そこで contextlost を送る', () => {
    const s = setup();
    s.lose();
    s.advance(3000);
    s.hide();
    expect(s.sent).toEqual([['contextlost', { message: 'visible/ready', tex: 40, ms: 3000 }]]);
    s.advance(GL_RESTORE_WAIT_MS);
    expect(s.sent).toHaveLength(1);
  });
  it('戻った後にまた失えば、それも別の 1 回として扱う', () => {
    const s = setup();
    s.lose();
    s.advance(500);
    s.restore();
    s.advance(60000);
    s.lose();
    s.advance(GL_RESTORE_WAIT_MS);
    expect(s.sent.map(([event, data]) => [event, data.ms])).toEqual([['recovered', 500], ['contextlost', GL_RESTORE_WAIT_MS]]);
    expect(s.calls).toEqual(['lost', 'restored', 'lost']);
  });
});
