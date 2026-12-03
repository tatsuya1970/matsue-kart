import { describe, expect, it } from 'vitest';
import { adsConfigured } from '../src/ads';

describe('adsConfigured', () => {
  const pub = 'ca-pub-9626616142283740';

  it('パブリッシャー ID とユニット ID がそろえば出す', () => {
    expect(adsConfigured(pub, { top: '1234567890', rank: '1234567890' })).toBe(true);
    expect(adsConfigured(pub, { top: '1234567890', rank: '' })).toBe(true);
  });

  it('ユニット ID が無いか数字でなければ出さない (開発サーバー・変数の設定漏れ)', () => {
    expect(adsConfigured(pub, { top: '', rank: '' })).toBe(false);
    expect(adsConfigured(pub, { top: '%VITE_ADSENSE_SLOT_TOP%', rank: '' })).toBe(false);
  });

  it('パブリッシャー ID が無いか形が違えば出さない', () => {
    expect(adsConfigured('', { top: '1234567890', rank: '' })).toBe(false);
    expect(adsConfigured('pub-9626616142283740', { top: '1234567890', rank: '' })).toBe(false);
  });
});
