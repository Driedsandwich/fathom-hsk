# HSKSwap DepthGuard

> **Note for this repository.** These are the original Japanese development notes from the first fork measurements. The test count in the section "金庫と試験結果" (15) predates `test/agent.ts`; the current suite is 30 Hardhat tests (see [README.md](../README.md)). The linked `test_output.txt` is not included in this repository, and commands are meant to be run from the repository root.


HSK Chain 本線のブロック **30564383** を Hardhat でフォーク（その時点の本線の状態を手元に再現）し、10,000 WHSK の売り信号を試した。許容する価格への影響が 100 bps なら全量、10 bps なら一度に売れる量は 5,200 WHSK だった。後者で分割を許すと、5,200 WHSK と 4,800 WHSK の計画になる。探索の刻みは 100 WHSK。

## 再現手順

このディレクトリで実行する。Node 22.15.0、npm 10.9.2、Hardhat 2.26.3、viem 2.31.7、TypeScript 5.8.3、solc 0.8.26 で確認した。nvm を使う場合は次のとおり。

```sh
nvm install
nvm use
npm ci
npm run typecheck
npm test
npm run demo:fork
```

Solidity だけをコンパイルするには `npm run compile` を使う。コンパイラは npm 同梱の solc-js。直接依存の版は完全指定し、ロックファイルの全256エントリについて npm 公開日が 2026-11-10 より前であることを確認した。

fork の読み込みには [HSK 本線 RPC](https://mainnet.hsk.xyz) が必要。起動時に上流 chainId 177、送信先の Hardhat chainId 31337 を照合する。試験には Hardhat のアカウントなりすまし機能と `hardhat_setBalance` を使う。鍵やトークンの設定は不要。別ブロックの状態を調べる例は `HSK_FORK_BLOCK=30564383 npm run demo:fork`。以下の数値と試験の境界条件は既定ブロックに対応する。

## fork での深さ

`factory.getPool` に各ペアと手数料段 100、500、3000、10000 を指定した。両ペアともこの4段のうち非ゼロの番地が返ったのは **3000**（30 bps）。`decimals()` の値は WHSK 18、USDT 6、WETH 18、USDC.e 6、WBTC 8 だった。

| 入力 → 出力 | プール | mid（USDT / 入力1枚） | 100 bps 以内の最大入力 | 探索範囲と刻み |
|---|---|---:|---:|---|
| WHSK → USDT | `0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC` | 0.080802678027 | 10,000 WHSK | 10,000 WHSK まで、100 WHSK 刻み |
| WETH → USDT | `0xb92b79ed6b370D5cFee2E14B1D0983C258304C16` | 1,736.691240780533 | 0.24 WETH | 2 WETH まで、0.02 WETH 刻み |

すべて **block 30564383** の QuoterV2 見積もり。受取量は手数料込み。価格への影響欄からは手数料を差し引いている。

| 希望額の割合 | 入力 WHSK | 受取 USDT | 価格への影響 bps | 入力 WETH | 受取 USDT | 価格への影響 bps |
|---:|---:|---:|---:|---:|---:|---:|
| 1% | 100 | 8.055872 | 0.20 | 0.02 | 34.601238 | 8.18 |
| 5% | 500 | 40.276267 | 0.96 | 0.10 | 172.440813 | 40.73 |
| 25% | 2,500 | 201.304032 | 4.79 | 0.50 | 848.342297 | 200.37 |
| 50% | 5,000 | 402.414964 | 9.57 | 1.00 | 1,663.259044 | 392.83 |
| 100% | 10,000 | 804.058639 | 19.11 | 2.00 | 3,200.418344 | 755.88 |

## 取引判断と最低受取量

同じブロックで WHSK → USDT、希望 10,000 WHSK、最低純利ざや 10 bps とした。最初の4行の期待利ざやは 180 bps。各回の最低受取量は USDT 表示。

| 判断 | 条件 | 各回の入力 WHSK | 各回の最低受取 USDT | 理由 |
|---|---|---|---|---|
| FULL | 影響上限 100 bps | 10,000 | 797.522433 | WITHIN_LIMITS |
| REDUCE | 影響上限 10 bps、1回まで | 5,200 | 418.493231 | IMPACT_OVER_LIMIT, PART_LIMIT |
| SPLIT | 影響上限 10 bps、4回まで | 5,200 + 4,800 | 418.493231、386.301444 | IMPACT_OVER_LIMIT |
| SPLIT | 影響上限 100 bps、1回上限 2,500 WHSK | 2,500 × 4 | 各 199.380609 | PER_SWAP_CAP |
| SKIP | 期待利ざや 20 bps | 0 | — | EDGE_BELOW_COST |

- `src/depth.ts` は factory、token0/1、slot0、decimals、各見積もりを同じブロックで読む。mid は入力が token0 なら `sqrtPriceX96² / 2¹⁹²`、逆向きならその逆数。計算は最小単位の整数と分数で行い、人間向けの表示時に桁を合わせる。
- `I = amountIn × mid` とすると、価格への影響は `max(0, (1 − amountOut / I) × 1,000,000 − fee)` を 1 pip 単位で切り上げた値。100 pips が 1 bp。費用はこの影響とプール手数料の合計。ガス代はこの定義の対象外。
- 最大入力は希望額以下のロットで二分探索する。出力額の整数丸めで平均価格が局所的に上下する場合に備え、区間の最大出力でも最小入力の価格条件を満たせない範囲を除いて上半分から調べる。ロットを省略すると入力トークンの最小単位になる。刻みを細かくすると RPC 呼び出しが増えうる。
- `src/decide.ts` は測定済みのサイズから大きい順に各回を選ぶ。指定する1回上限を `measureDepth` の `perSwapCap` にも渡すと、そのサイズと端数の見積もりを計画に使える。回数内に全量を収められない場合は実行可能な1回分に減らす。各回について「期待利ざや − 費用」が最低純利ざやを下回る場合は注文全体を見送る。
- 最低受取量は、①手数料＋許容する価格への影響と、②期待利ざや−最低純利ざやのうち、厳しい方の費用上限から逆算する。出力トークンの最小単位で切り上げ、下限は1。決定 JSON はキーを再帰的にソートし、bigint は10進文字列、各回は実行順に格納する。その UTF-8 バイト列の keccak256 が `decisionHash`。
- `src/stoploss.ts` は取得原価（出力トークン建て）と mid 評価額から含み損を計算する。発動線に達すると、価格への影響と1回上限を満たすサイズで段階売却を計画する。`UNEXITABLE` は残量に使えるロットがない場合で、残量とその数量に比例配分した含み損を返す。測定不足は `REQUOTE`、計画回数の上限到達は `STAGE_LIMIT` で判別できる。

分割計画の各見積もりは同じ時点の流動性を使う。連続約定では先の売りが次の価格を動かす。下記の4回でも実受取量は順に低下した。後続回が最低受取量を満たせなくなると、その回は revert する。

## 金庫と試験結果

**15件成功、0件失敗、0件スキップ**。型検査、Solidity コンパイル、デモ起動も成功した。全出力は [test_output.txt](test_output.txt) に収録。

`contracts/DepthGuard.sol` はデプロイ時に owner、agent、router を固定する。owner の `deposit` で受け取った数量と交換による受取量だけを運用残高に加える。各トークンに1回上限と UTC 日次上限を設け、再設定しても当日使用量を引き継ぐ。agent の発注では入力全量の使用、金庫の受取残高差、最低受取量を照合する。router への承認は各取引の入力額に限り、完了時にゼロに戻す。

| fork 試験 | 確認した結果 |
|---|---|
| 初期資金 | owner に HSK を付与し、51,000 HSK をラップ。50,000 WHSK を金庫へ預け、うち 100 WHSK を USDT に交換 |
| FULL の約定 | 10,000 WHSK → 804.027789 USDT。金庫の残高差とイベントが一致 |
| SPLIT の約定 | 2,500 WHSK × 4回 → 201.296302、201.103214、200.910403、200.717869 USDT。全4イベントで同じ decisionHash と各回の最低受取量を照合 |
| ガード | 1回上限、日次上限、停止中、権限外、未許可ペア、最低受取量ゼロ、到達不能な最低受取量で revert。UTC 翌日への切替と owner の引出しも確認 |
| 損切り | 10 bps 制限で 5,200 + 4,800 WHSK を計画。1 bp 制限・2,500 WHSK 刻みでは 10,000 WHSK が出られず、残る含み損は 808.026780 USDT |
| 一部だけ売れる損切り | 0.00003 WHSK に対して 0.00002 WHSK を売る計画。残る 0.00001 WHSK は見積もりが最小出力単位に届かず、出られない数量と含み損 0.000001 USDT を返した |

FULL と SPLIT の約定試験は、初期資金を用意した同一の fork スナップショットから各々開始する。上の約定値はローカル block 30564391〜30564394 での結果。深さの表は初期資金を交換する前の block 30564383 を測ったもの。

## 未確認

- 4段以外の独自手数料段の有無は未確認。
- 今回の試験では、テスト網の同一番地の状態、本線へのデプロイ・実取引は未確認。
- ローカル EVM には Cancun を指定した。HSK Chain の過去のハードフォーク適用履歴は未確認。
- 固定ブロック以降の流動性と、実運用時に次の分割注文までに回復する深さは未確認。

ABI の参照元は Uniswap の [IQuoterV2](https://github.com/Uniswap/v3-periphery/blob/main/contracts/interfaces/IQuoterV2.sol) と [IV3SwapRouter](https://github.com/Uniswap/swap-router-contracts/blob/main/contracts/interfaces/IV3SwapRouter.sol)。
