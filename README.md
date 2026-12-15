# osky-relay

[OpenSky Network](https://opensky-network.org/) の REST API から日本のまわりの飛行機の位置を取り、飛行機雲の表示(テスト中)のサーバーに送る中継です。

- GitHub Actions で10分ごとに起動します。まだ送っていない時刻(90秒ごと・55分前まで)をまとめて取って送り、終わります。
- 送り先と鍵、OpenSky の API クライアントは、リポジトリの Secrets に入れます。ログには出しません。
- 定期実行が60日で止まらないように、毎週月曜に有効にし直します。

## Secrets

| 名前 | 中身 |
|---|---|
| `OSKY_RELAY_URL` | 送り先のサーバー |
| `OSKY_RELAY_KEY` | 送り先の鍵 |
| `OSKY_CLIENT_ID` | OpenSky の API クライアントの ID |
| `OSKY_CLIENT_SECRET` | OpenSky の API クライアントの秘密 |

## ファイル

- `osky-relay.mjs`: 中継のプログラム。Node.js 18 以上で動き、ほかのパッケージは要りません。
- `.github/workflows/osky-relay.yml`: 定期実行の設定です。

飛行機の位置のデータ: © OpenSky Network

