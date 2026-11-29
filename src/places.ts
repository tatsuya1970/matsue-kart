// 経由地の紹介の看板。地点を通るとき、写真と短い紹介文を載せたカードを画面に出す (hud.ts の showPlace)。
//
// 写真は Wikimedia Commons の自由ライセンスのもの (撮影者とライセンスはカードの下と DATA_LICENSE.md に記す)。
// Commons に自由ライセンスの写真が無いくにびき大橋と松江市役所 (庁舎そのものを写した写真が無い) だけは、
// ゲーム画面で代えている。どれも 800x450 (16:9) の JPEG (写真は切り抜いて縮めたもの) で、public/photos/ に置く。
// キーは data/course.json の経由地の name (日本語)。
import { assetUrl } from './geo';

export interface PlaceInfo {
  /** public/photos/ の中のファイル名 */
  photo: string;
  /** 紹介文 (日本語・英語) */
  ja: string;
  en: string;
  /** 写真の撮影者とライセンス。null はゲーム画面 */
  credit: { by: string; license: string } | null;
}

export const PLACES: Record<string, PlaceInfo> = {
  '松江駅': {
    photo: 'station.jpg',
    ja: 'JR 山陰本線の駅で、前後の線路は高架になっている。レースは駅北口の駅前通りから始まり、JR の高架をくぐってここへ帰ってくる。',
    en: 'A station on the JR San\'in Main Line, which runs on a viaduct here. The race starts on the street outside the north exit and comes back here under the JR viaduct.',
    credit: { by: 'Niiryoku2910', license: 'CC BY-SA 4.0' },
  },
  'くにびき大橋': {
    photo: 'kunibiki.jpg',
    ja: '松江駅の北で大橋川を渡る大きな橋。渡ったら島根県庁の前を北へ向かう。',
    en: 'A large bridge over the Ohashi River, just north of Matsue Station. On the far side, the course heads north past the Shimane Prefectural Office.',
    credit: null,
  },
  '島根県庁': {
    photo: 'prefoffice.jpg',
    ja: '松江市殿町にある島根県の県庁舎。コースは県道37号で東庁舎の前を北へ走り、松江城の城山へ向かう。',
    en: 'The Shimane Prefectural Government Office in Tonomachi, Matsue. The course runs north on Prefectural Route 37 past the East Building, toward the castle hill.',
    credit: { by: 'Asturio Cantabrio', license: 'CC BY-SA 4.0' },
  },
  '松江城': {
    photo: 'castle.jpg',
    ja: '城山の上に建つ天守は国宝。ゲームの天守は PLATEAU の LOD3 モデルで、壁・屋根・破風・窓まで一面ずつ形を持つ。',
    en: 'The keep on the castle hill is a National Treasure. In the game it is PLATEAU\'s LOD3 model, with every wall, roof, gable and window modelled face by face.',
    credit: { by: '663highland', license: 'CC BY 2.5' },
  },
  '塩見縄手': {
    photo: 'shiomi.jpg',
    ja: '松江城の堀に沿った通り。塀をめぐらせた屋敷が並び、小泉八雲（ラフカディオ・ハーン）の旧居もある。',
    en: 'A street along the moat of Matsue Castle, lined with walled residences. Lafcadio Hearn\'s former home is here too.',
    credit: { by: '663highland', license: 'CC BY 2.5' },
  },
  '松江市役所': {
    photo: 'cityhall.jpg',
    ja: '松江市の市役所。コースは国道431号で市役所の南側を東へ抜け、宍道湖大橋へ向かう。',
    en: 'Matsue City Hall. The course runs east on Route 431 along its south side, heading for the Shinjiko Ohashi Bridge.',
    credit: null,
  },
  '宍道湖大橋': {
    photo: 'ohashi.jpg',
    ja: '宍道湖のほとりに架かる橋。県道37号で北から南へ渡り、湖岸の宍道湖夕日スポットへ向かう。',
    en: 'A bridge at the edge of Lake Shinji. The course crosses it north to south on Prefectural Route 37, heading for the lakeside Sunset Spot.',
    credit: { by: '663highland', license: 'CC BY 2.5' },
  },
  '宍道湖夕日スポット': {
    photo: 'sunset.jpg',
    ja: '国道9号の湖岸にある夕日の名所（とるぱ）。沖に嫁ヶ島が浮かび、その先に宍道湖が西へ 17km 続く。',
    en: 'A lakeside sunset viewpoint on Route 9, known as Torupa. Yomegashima island floats offshore, and Lake Shinji stretches 17 km to the west.',
    credit: { by: '島根県', license: 'CC BY 4.0' },
  },
};

export function placePhotoUrl(p: PlaceInfo): string {
  return assetUrl(`photos/${p.photo}`);
}

/** 写真を先に読んでおく (地点を通ったときに、カードの写真が空のまま出ないように) */
export function preloadPlacePhotos(): void {
  for (const p of Object.values(PLACES)) {
    const img = new Image();
    img.decoding = 'async';
    img.src = placePhotoUrl(p);
  }
}
